import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { PACKET_SCHEMA_VERSION } from "./domain.js";
import type {
  ApplicationPacket,
  ApplicationPacketRecord,
  JobSnapshot,
  MatchResult,
  NormalizedJob,
  ProfileVersion,
  StoredEvidenceCard,
} from "./domain.js";
import { CareerOpsError } from "./errors.js";
import type { Ledger } from "./ledger.js";
import { scoreJob } from "./matching.js";
import { greenhouseSourceKey } from "./jobs.js";
import { ingestGenericJobUrl } from "./url-ingest.js";
import { cleanPlainText, escapeMarkdown, newId, normalizeText, nowIso, safeFilename, truncate } from "./utils.js";
import type { Workspace } from "./workspace.js";

export type ApplySelector =
  | { kind: "reference"; inputReference: string }
  | { kind: "greenhouse-snapshot"; boardToken: string; jobId: string };

export interface ApplyResult {
  packet: ApplicationPacket;
  markdownPath: string;
  jsonPath: string;
  archivePath: string;
  resolvedFrom: "url" | "known-job" | "greenhouse-snapshot";
}

function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(value.trim());
}

function jobNames(job: NormalizedJob): string[] {
  return [job.title, `${job.company} ${job.title}`, `${job.company} — ${job.title}`].map(normalizeText);
}

function candidateSummary(snapshot: JobSnapshot): Record<string, string> {
  return {
    title: snapshot.job.title,
    company: snapshot.job.company,
    location: snapshot.job.location,
    source: snapshot.job.source.sourceUrl ?? snapshot.job.source.sourceKey,
  };
}

/** Resolve a known role only when a title/name reference maps to exactly one latest snapshot. */
export function resolveKnownJob(reference: string, snapshots: JobSnapshot[]): JobSnapshot {
  const query = normalizeText(reference);
  if (query.length === 0) {
    throw new CareerOpsError("INVALID_ARGUMENT", "apply needs a job URL or a non-empty prior job title/name.");
  }

  const exact = snapshots.filter((snapshot) => jobNames(snapshot.job).includes(query));
  if (exact.length === 0) {
    const suggestions = snapshots
      .filter((snapshot) => jobNames(snapshot.job).some((name) => name.includes(query) || query.includes(name)))
      .slice(0, 10)
      .map(candidateSummary);
    throw new CareerOpsError(
      "JOB_NOT_FOUND",
      "No exact previously researched job matched that name. Use an exact title or exact company + title, or provide an http(s) URL.",
      { reference, ...(suggestions.length === 0 ? {} : { suggestions }) },
    );
  }
  if (exact.length > 1) {
    throw new CareerOpsError(
      "AMBIGUOUS_JOB",
      "More than one known job exactly matches that name. Use an exact company + title or a job URL.",
      { reference, candidates: exact.slice(0, 10).map(candidateSummary) },
    );
  }
  const candidate = exact[0];
  if (candidate === undefined) {
    throw new CareerOpsError("JOB_NOT_FOUND", "No previously researched job matched that name.");
  }
  return candidate;
}

function evidenceRelevantToJob(evidence: StoredEvidenceCard[], job: NormalizedJob): StoredEvidenceCard[] {
  const requirementText = normalizeText(`${job.title} ${job.skills.join(" ")} ${job.description}`);
  return evidence.filter((card) =>
    card.tags.some((tag) => {
      const normalizedTag = normalizeText(tag);
      return normalizedTag.length > 0 && requirementText.includes(normalizedTag);
    }),
  );
}

function packetFor(
  profile: ProfileVersion,
  snapshot: JobSnapshot,
  inputReference: string,
  match: MatchResult,
  evidenceUsed: StoredEvidenceCard[],
): ApplicationPacket {
  return {
    schemaVersion: PACKET_SCHEMA_VERSION,
    packetId: newId("packet"),
    createdAt: nowIso(),
    status: "review-required-no-submission",
    draftLimited: !snapshot.job.source.detailed,
    profileVersionId: profile.id,
    jobSnapshotId: snapshot.id,
    inputReference,
    job: snapshot.job,
    match,
    evidenceUsed,
    safety: {
      submitted: false,
      browserLoginAutomation: false,
      captchaOrMfaBypass: false,
      autofillSubmitDeferred: true,
      futurePerApplicationConsentRequired: true,
    },
  };
}

function markdownList(items: string[], empty: string): string {
  return items.length === 0 ? `- ${empty}` : items.map((item) => `- ${escapeMarkdown(item)}`).join("\n");
}

export function renderApplicationPacket(packet: ApplicationPacket): string {
  const job = packet.job;
  const evidence = packet.evidenceUsed.map((card) => `${card.claim} — source: ${card.source}; tags: ${card.tags.join(", ")}`);
  const sourceUrl = job.source.sourceUrl ?? job.source.sourceKey;
  const sourceFormBoundary = job.source.type === "greenhouse-public-api"
    ? "This eligible researched Greenhouse packet may be inspected against the documented public form schema and prepared as a local consent-bound artifact; any future transmission would require explicit per-application consent, but CareerOps never accepts the employer key required for Greenhouse POST."
    : "This source has no CareerOps form-review or submission capability. Review and apply only through the original provider/employer flow after your own explicit per-application consent; CareerOps does not use source credentials, browser automation, or undocumented endpoints.";
  const safetyNotice = [
    "No application was sent. CareerOps does not collect credentials, automate browser logins, bypass CAPTCHA/MFA, or submit forms.",
    sourceFormBoundary,
  ];
  const limitedNotice = packet.draftLimited
    ? [
        "## Draft-limited notice",
        "Detailed role content could not be extracted from this source. This packet deliberately does not infer employer requirements, qualifications, salary, or candidate claims.",
        "Verify the original job page manually before adapting any resume, cover letter, or application response.",
        "",
      ]
    : [];
  const excerpt = !packet.draftLimited && job.description.length > 0
    ? ["## Source detail excerpt", `> ${escapeMarkdown(truncate(job.description, 1_200))}`, ""]
    : [];

  return [
    "# CareerOps application packet",
    "",
    "**Status: REVIEW REQUIRED — no application was sent.**",
    "",
    "## Safety boundary",
    ...safetyNotice.map((notice) => `- ${notice}`),
    "",
    "## Source snapshot",
    `- **Role:** ${escapeMarkdown(job.title)}`,
    `- **Company:** ${escapeMarkdown(job.company)}`,
    `- **Location classification:** ${escapeMarkdown(job.location)} (${job.country})`,
    `- **Source:** <${sourceUrl}>`,
    ...(job.source.attribution === undefined ? [] : [`- **Attribution:** ${escapeMarkdown(job.source.attribution)}`]),
    `- **Freshness:** ${job.source.freshness}; fetched ${job.source.fetchedAt}`,
    `- **Extractable role detail:** ${job.source.detailed ? "yes" : "no"}`,
    `- **Snapshot ID:** ${packet.jobSnapshotId}`,
    "",
    ...limitedNotice,
    ...excerpt,
    "## Transparent fit assessment",
    `- **Score:** ${packet.match.score}/100 (${packet.match.confidence} confidence; ${packet.match.eligible ? "eligible" : "blocked"})`,
    `- **Weights:** role ${packet.match.explanation.breakdown.role}/30; skills ${packet.match.explanation.breakdown.skills}/35; US/location ${packet.match.explanation.breakdown.location}/15; preferences ${packet.match.explanation.breakdown.preferences}/10; authorization ${packet.match.explanation.breakdown.authorization}/10`,
    "",
    "### Blockers",
    markdownList(packet.match.explanation.blockers, "None identified by the local rules. Manual review is still required."),
    "",
    "### Matched evidence",
    markdownList(packet.match.explanation.matchedEvidence, "No role-specific evidence was inferred."),
    "",
    "### Missing or unproven evidence",
    markdownList(packet.match.explanation.missingEvidence, "No gap was identified from the available source detail."),
    "",
    "## Source-backed evidence cards selected",
    markdownList(evidence, "No evidence card automatically matched this source. Do not add unsupported claims."),
    "",
    "## Manual review checklist",
    "- Confirm the job is current, US-based, and appropriate for your work authorization.",
    "- Check every claim against its cited source before using it in application material.",
    "- Decide independently whether to apply. This packet is not an application and has no submit action.",
    "",
  ].join("\n");
}

interface StagedArtifact {
  finalPath: string;
  temporaryPath: string;
}

/** Stage packet artifacts before promotion and remove all owned paths on failure. */
class PacketArtifactTransaction {
  private readonly staged: StagedArtifact[] = [];
  private readonly promoted: string[] = [];

  public async stage(finalPath: string, contents: string): Promise<void> {
    const temporaryPath = `${finalPath}.${newId("write")}.tmp`;
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
    await chmod(temporaryPath, 0o600).catch(() => undefined);
    this.staged.push({ finalPath, temporaryPath });
  }

  public async promote(): Promise<void> {
    for (const artifact of this.staged) {
      await rename(artifact.temporaryPath, artifact.finalPath);
      this.promoted.push(artifact.finalPath);
      await chmod(artifact.finalPath, 0o600).catch(() => undefined);
    }
  }

  public async rollback(): Promise<void> {
    await Promise.all([
      ...this.staged.map(({ temporaryPath }) => rm(temporaryPath, { force: true }).catch(() => undefined)),
      ...this.promoted.map((path) => rm(path, { force: true }).catch(() => undefined)),
    ]);
  }
}

/**
 * Generate review artifacts in the explicit external workspace. This function has
 * no submit path: it only archives a snapshot and writes Markdown/JSON packets.
 */
export async function runApply(
  ledger: Ledger,
  workspace: Workspace,
  selectorOrReference: ApplySelector | string,
): Promise<ApplyResult> {
  const profile = ledger.getActiveProfile();
  const selector: ApplySelector = typeof selectorOrReference === "string"
    ? { kind: "reference", inputReference: selectorOrReference }
    : selectorOrReference;
  const cleanedReference = selector.kind === "reference" ? cleanPlainText(selector.inputReference) : "";
  let snapshot: JobSnapshot;
  let resolvedFrom: ApplyResult["resolvedFrom"];

  if (selector.kind === "greenhouse-snapshot") {
    const sourceKey = greenhouseSourceKey(selector.boardToken, selector.jobId);
    const known = ledger.getLatestJobSnapshotBySourceKey(sourceKey);
    if (known === undefined || known.job.source.type !== "greenhouse-public-api") {
      throw new CareerOpsError(
        "JOB_NOT_FOUND",
        "No previously researched Greenhouse job matched that board token and job-post ID. Run research --greenhouse first; apply never fetches a board.",
      );
    }
    snapshot = known;
    resolvedFrom = "greenhouse-snapshot";
  } else if (looksLikeUrl(cleanedReference)) {
    const ingested = await ingestGenericJobUrl(cleanedReference);
    const created = ledger.createJobSnapshots([{ job: ingested.job, raw: ingested.raw }]);
    const first = created[0];
    if (first === undefined) {
      throw new CareerOpsError("WORKSPACE_ERROR", "CareerOps could not persist the URL job snapshot.");
    }
    snapshot = first;
    resolvedFrom = "url";
  } else {
    snapshot = resolveKnownJob(cleanedReference, ledger.getLatestJobSnapshots());
    resolvedFrom = "known-job";
  }

  const match = scoreJob(profile.profile, snapshot.job);
  const evidence = evidenceRelevantToJob(ledger.getEvidenceCards(profile.id), snapshot.job);
  const persistedReference = resolvedFrom === "url"
    ? snapshot.job.source.sourceUrl ?? snapshot.job.url ?? cleanedReference
    : resolvedFrom === "greenhouse-snapshot"
      ? snapshot.job.source.sourceKey
      : cleanedReference;
  const packet = packetFor(profile, snapshot, persistedReference, match, evidence);
  const baseName = safeFilename(packet.packetId);
  const markdownPath = join(workspace.packetsPath, `${baseName}.md`);
  const jsonPath = join(workspace.packetsPath, `${baseName}.json`);
  const archivePath = join(workspace.archivesPath, `${safeFilename(packet.packetId)}-${safeFilename(snapshot.id)}.json`);
  const artifacts = new PacketArtifactTransaction();

  try {
    await artifacts.stage(
      archivePath,
      `${JSON.stringify({ archiveVersion: 1, archivedAt: nowIso(), snapshot }, null, 2)}\n`,
    );
    await artifacts.stage(markdownPath, renderApplicationPacket(packet));
    await artifacts.stage(jsonPath, `${JSON.stringify(packet, null, 2)}\n`);
    await artifacts.promote();
    const record: ApplicationPacketRecord = { packet, markdownPath, jsonPath, archivePath };
    ledger.createApplicationPacket(record);
    return { packet, markdownPath, jsonPath, archivePath, resolvedFrom };
  } catch (cause) {
    await artifacts.rollback();
    throw cause;
  }
}
