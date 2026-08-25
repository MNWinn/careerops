import { basename } from "node:path";

import type { JobSnapshot, MatchResult, NormalizedJob, ProfileVersion } from "./domain.js";
import { fetchGreenhouseBoard, greenhouseRawJobs, normalizeFixtureJob, normalizeGreenhouseBoard, sourceRecordForJob } from "./jobs.js";
import type { Ledger } from "./ledger.js";
import { scoreJob } from "./matching.js";
import { cleanPlainText, truncate } from "./utils.js";
import { loadAndValidateJobFile } from "./validation.js";

export type ResearchSource =
  | { kind: "jobs-file"; path: string }
  | { kind: "greenhouse-public-api"; boardToken: string };

export interface ResearchRow {
  snapshot: JobSnapshot;
  match: MatchResult;
}

export interface ResearchReport {
  generatedAt: string;
  profileVersion: Pick<ProfileVersion, "id" | "fingerprint" | "createdAt">;
  source: ResearchSource;
  rows: ResearchRow[];
}

export async function runResearch(ledger: Ledger, source: ResearchSource): Promise<ResearchReport> {
  const profileVersion = ledger.getActiveProfile();
  let normalized: NormalizedJob[];
  let rawRecords: unknown[];

  if (source.kind === "jobs-file") {
    const inputs = await loadAndValidateJobFile(source.path);
    const fetchedAt = new Date().toISOString();
    normalized = inputs.map((input) => normalizeFixtureJob(input, source.path, fetchedAt));
    rawRecords = inputs;
  } else {
    const payload = await fetchGreenhouseBoard(source.boardToken);
    normalized = normalizeGreenhouseBoard(source.boardToken, payload);
    // Preserve the original public API records so a later Greenhouse form
    // inspection is bound to the researched source, not a reconstructed view.
    rawRecords = greenhouseRawJobs(payload);
  }

  const snapshots = ledger.createJobSnapshots(
    normalized.map((job, index) => ({
      job,
      raw: rawRecords[index] ?? sourceRecordForJob(job),
    })),
  );
  const matches = snapshots.map((snapshot) => ({
    jobSnapshotId: snapshot.id,
    match: scoreJob(profileVersion.profile, snapshot.job),
  }));
  ledger.createMatches(profileVersion.id, matches);
  ledger.recordAudit("research.completed", {
    profileVersionId: profileVersion.id,
    source: source.kind,
    ...(source.kind === "jobs-file" ? { jobsFile: source.path } : { boardToken: source.boardToken }),
    jobsPersisted: snapshots.length,
    eligibleMatches: matches.filter(({ match }) => match.eligible).length,
  });

  return {
    generatedAt: new Date().toISOString(),
    profileVersion: {
      id: profileVersion.id,
      fingerprint: profileVersion.fingerprint,
      createdAt: profileVersion.createdAt,
    },
    source,
    rows: snapshots
      .map((snapshot, index) => ({ snapshot, match: matches[index]?.match ?? scoreJob(profileVersion.profile, snapshot.job) }))
      .sort((left, right) => right.match.score - left.match.score || left.snapshot.job.title.localeCompare(right.snapshot.job.title)),
  };
}

function fit(value: string, width: number): string {
  return truncate(cleanPlainText(value), width).padEnd(width, " ");
}

function sourceLabel(source: ResearchSource): string {
  return source.kind === "jobs-file"
    ? `local file: ${cleanPlainText(basename(source.path))}`
    : `Greenhouse public board API: ${cleanPlainText(source.boardToken)}`;
}

/** Human-readable research report with details kept beneath a compact score table. */
export function renderResearchTable(report: ResearchReport): string {
  const header = [
    fit("TITLE", 30),
    fit("COMPANY", 18),
    fit("LOCATION", 19),
    fit("SCORE", 7),
    fit("CONFIDENCE", 11),
    "STATUS",
  ].join("  ");
  const divider = "-".repeat(header.length);
  const rows = report.rows.map(({ snapshot, match }) =>
    [
      fit(snapshot.job.title, 30),
      fit(snapshot.job.company, 18),
      fit(snapshot.job.location, 19),
      fit(String(match.score), 7),
      fit(match.confidence, 11),
      match.eligible ? "eligible" : "blocked",
    ].join("  "),
  );
  const detail = report.rows
    .map(({ snapshot, match }) => {
      const blocks = match.explanation.blockers.length > 0 ? cleanPlainText(match.explanation.blockers.join("; ")) : "none";
      const matched = match.explanation.matchedEvidence.length > 0 ? cleanPlainText(match.explanation.matchedEvidence.join("; ")) : "none";
      const missing = match.explanation.missingEvidence.length > 0 ? cleanPlainText(match.explanation.missingEvidence.join("; ")) : "none";
      return [
        `• ${cleanPlainText(snapshot.job.company)} — ${cleanPlainText(snapshot.job.title)} [${match.score}/100, ${match.confidence}]`,
        `  blockers: ${blocks}`,
        `  matched evidence: ${matched}`,
        `  missing/unproven: ${missing}`,
        `  source: ${snapshot.job.source.type}; ${snapshot.job.source.freshness}; fetched ${snapshot.job.source.fetchedAt}`,
      ].join("\n");
    })
    .join("\n");

  return [
    "CareerOps research (local ledger; no application was submitted)",
    `Profile version: ${report.profileVersion.id}`,
    `Source: ${sourceLabel(report.source)}`,
    "",
    header,
    divider,
    ...rows,
    "",
    "Match explanations",
    detail || "No jobs were returned by this source.",
    "",
    "Scoring is deterministic: role 30 + skills 35 + US/location 15 + preferences 10 + authorization 10. Any hard blocker yields 0 and blocked.",
  ].join("\n");
}
