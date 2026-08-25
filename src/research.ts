import { basename } from "node:path";

import type { JobSnapshot, MatchResult, NormalizedJob, ProfileVersion } from "./domain.js";
import { CareerOpsError, isCareerOpsError } from "./errors.js";
import { normalizeFixtureJob, sourceRecordForJob } from "./job-normalization.js";
import type { Ledger } from "./ledger.js";
import { scoreJob } from "./matching.js";
import { researchContextForProfile, type ResearchContext } from "./research-context.js";
import type { ConfiguredSource, SourceRefreshRun } from "./sources.js";
import { sourceConfigurationKey, sourceConfigSummary } from "./sources.js";
import { cleanPlainText, hashJson, newId, normalizeText, nowIso, truncate } from "./utils.js";
import { loadAndValidateJobFile } from "./validation.js";
import { createConnectorTransport } from "./connectors/http.js";
import { greenhouseConnector, validateGreenhouseBoardToken } from "./connectors/greenhouse.js";
import { leverConnector, validateLeverSite } from "./connectors/lever.js";
import type {
  ConnectorCollection,
  ConnectorId,
  ConnectorManifest,
  ConnectorTransport,
  GreenhouseSourceConfig,
  LeverRegion,
  LeverSourceConfig,
  PersistedConnectorConfig,
  UsaJobsRuntimeCredentials,
  UsaJobsSourceConfig,
} from "./connectors/types.js";
import {
  CAREEROPS_USAJOBS_API_KEY_ENV,
  CAREEROPS_USAJOBS_EMAIL_ENV,
  planUsaJobsQueries,
  usaJobsConnector,
  validateUsaJobsApiKeyEnvironmentName,
  validateUsaJobsEmailEnvironmentName,
} from "./connectors/usajobs.js";

/** Legacy one-off modes remain available; none accept a secret value. */
export type ResearchSource =
  | { kind: "jobs-file"; path: string }
  | { kind: "greenhouse-public-api"; boardToken: string; companyLabel?: string }
  | { kind: "lever-public-api"; site: string; region?: LeverRegion; companyLabel?: string }
  | {
      kind: "usajobs-public-api";
      apiKeyEnv: string;
      userAgentEnv: string;
      resultsPerPage?: number;
      maxPages?: number;
    };

export interface ConfiguredSourcesScope {
  kind: "configured-sources";
  sourceCount: number;
}

export type ResearchScope = ResearchSource | ConfiguredSourcesScope;

export interface ResearchProvenance {
  snapshotId: string;
  sourceKey: string;
  sourceType: string;
  sourceUrl?: string;
  connectorId?: string;
  sourceConfigVersionId?: string;
  refreshRunId?: string;
  observedAt: string;
  changeKind: "new" | "changed" | "unchanged" | "local-file";
}

export interface ResearchDuplicateCluster {
  reason: "same-canonical-public-url" | "same-company-title-and-location";
  memberCount: number;
  sourceKeys: string[];
}

export interface ResearchRow {
  snapshot: JobSnapshot;
  match: MatchResult;
  provenance: ResearchProvenance[];
  duplicate?: ResearchDuplicateCluster;
}

export interface ResearchWarning {
  sourceId?: string;
  connectorId?: ConnectorId;
  label?: string;
  code: string;
  message: string;
}

export interface ResearchRefreshSummary {
  refreshRunId: string;
  sourceId?: string;
  connectorId: ConnectorId;
  connectorVersion: string;
  status: "success" | "failed";
  listingsObserved: number;
  snapshotsCreated: number;
  unchangedListings: number;
  requestCount: number;
  completeInventory: boolean;
  queryPlan?: Readonly<Record<string, unknown>>;
}

export interface ResearchReport {
  generatedAt: string;
  profileVersion: Pick<ProfileVersion, "id" | "fingerprint" | "createdAt">;
  source: ResearchScope;
  rows: ResearchRow[];
  warnings: ResearchWarning[];
  refreshes: ResearchRefreshSummary[];
  /** A local explanation of conservative output clustering; no provenance is discarded. */
  deduplication: {
    policy: "strict-provider-identity plus conservative-explainable-cross-source-clusters";
    clusteredOpportunities: number;
  };
}

export interface ResearchOptions {
  /** Tests inject a mock; production defaults to the platform fetch. */
  fetchImplementation?: typeof fetch;
  /** Tests may inject a temporary environment; no value is persisted. */
  environment?: NodeJS.ProcessEnv;
  now?: Date;
}

interface ConnectorRunSpec {
  source: ResearchSource;
  sourceId?: string;
  sourceConfigVersionId?: string;
  label?: string;
  connectorId: ConnectorId;
  connectorManifest: ConnectorManifest;
  mode: "monitor" | "discover";
  config: PersistedConnectorConfig;
}

interface PersistedConnectorResult {
  rows: ResearchRow[];
  refresh: ResearchRefreshSummary;
}

/** Runtime values stay in this non-exported execution path only. */
function resolveUsaJobsRuntimeCredentials(
  config: UsaJobsSourceConfig,
  environment: NodeJS.ProcessEnv,
): UsaJobsRuntimeCredentials {
  if (config.apiKeyEnv !== CAREEROPS_USAJOBS_API_KEY_ENV || config.userAgentEnv !== CAREEROPS_USAJOBS_EMAIL_ENV) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "USAJOBS runtime credentials require CareerOps' dedicated environment-variable references.");
  }
  const apiKey = environment[config.apiKeyEnv];
  const userAgent = environment[config.userAgentEnv];
  if (
    typeof apiKey !== "string" || apiKey.trim().length === 0 || apiKey.length > 512 || /[\r\n]/u.test(apiKey) || apiKey.includes("\u0000") ||
    typeof userAgent !== "string" || userAgent.trim().length === 0 || userAgent.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(userAgent.trim())
  ) {
    throw new CareerOpsError(
      "USAJOBS_CREDENTIALS_REQUIRED",
      "USAJOBS needs a non-empty runtime API key and the registered-email User-Agent in CareerOps' dedicated local environment variables. Values are never accepted on the command line or stored.",
      { apiKeyEnv: config.apiKeyEnv, userAgentEnv: config.userAgentEnv },
    );
  }
  return Object.freeze({ apiKey: apiKey.trim(), userAgent: userAgent.trim() });
}

/** Internal failure wrappers retain only safe local request-count metadata. */
class ConnectorCollectionFailure extends Error {
  public constructor(
    public readonly sourceError: unknown,
    public readonly requestCount: number,
  ) {
    super("Connector collection failed.");
  }
}

class RecordedConnectorFailure extends Error {
  public constructor(
    public readonly sourceError: unknown,
    public readonly refresh: ResearchRefreshSummary,
  ) {
    super("Connector refresh failed.");
  }
}

function timestamp(options: ResearchOptions): string {
  return options.now === undefined ? nowIso() : options.now.toISOString();
}

function profileHeader(profileVersion: ProfileVersion): Pick<ProfileVersion, "id" | "fingerprint" | "createdAt"> {
  return {
    id: profileVersion.id,
    fingerprint: profileVersion.fingerprint,
    createdAt: profileVersion.createdAt,
  };
}

function sourceForConfigured(configured: ConfiguredSource): Exclude<ResearchSource, { kind: "jobs-file" }> {
  switch (configured.config.kind) {
    case "greenhouse":
      return {
        kind: "greenhouse-public-api",
        boardToken: configured.config.boardToken,
        ...(configured.config.companyLabel === undefined ? {} : { companyLabel: configured.config.companyLabel }),
      };
    case "lever":
      return {
        kind: "lever-public-api",
        site: configured.config.site,
        region: configured.config.region,
        ...(configured.config.companyLabel === undefined ? {} : { companyLabel: configured.config.companyLabel }),
      };
    case "usajobs":
      return {
        kind: "usajobs-public-api",
        apiKeyEnv: configured.config.apiKeyEnv,
        userAgentEnv: configured.config.userAgentEnv,
        resultsPerPage: configured.config.resultsPerPage,
        maxPages: configured.config.maxPages,
      };
  }
}

function connectorSpecForSource(source: Exclude<ResearchSource, { kind: "jobs-file" }>, configured?: ConfiguredSource): ConnectorRunSpec {
  if (configured !== undefined) {
    return {
      source,
      sourceId: configured.sourceId,
      sourceConfigVersionId: configured.versionId,
      label: configured.label,
      connectorId: configured.connectorId,
      connectorManifest: configured.connectorId === "greenhouse.public-board.v1"
        ? greenhouseConnector.manifest
        : configured.connectorId === "lever.public-postings.v1"
          ? leverConnector.manifest
          : usaJobsConnector.manifest,
      mode: configured.mode,
      config: configured.config,
    };
  }
  switch (source.kind) {
    case "greenhouse-public-api": {
      const config: GreenhouseSourceConfig = {
        kind: "greenhouse",
        boardToken: validateGreenhouseBoardToken(source.boardToken),
        includeContent: true,
        countryPolicy: "all_locations_verified_us",
        ...(source.companyLabel === undefined ? {} : { companyLabel: cleanPlainText(source.companyLabel) }),
      };
      return {
        source,
        connectorId: greenhouseConnector.manifest.id,
        connectorManifest: greenhouseConnector.manifest,
        mode: "monitor",
        config,
      };
    }
    case "lever-public-api": {
      const config: LeverSourceConfig = {
        kind: "lever",
        site: validateLeverSite(source.site),
        region: source.region ?? "global",
        countryPolicy: "all_locations_verified_us",
        ...(source.companyLabel === undefined ? {} : { companyLabel: cleanPlainText(source.companyLabel) }),
      };
      return {
        source,
        connectorId: leverConnector.manifest.id,
        connectorManifest: leverConnector.manifest,
        mode: "monitor",
        config,
      };
    }
    case "usajobs-public-api": {
      const resultsPerPage = source.resultsPerPage ?? 50;
      const maxPages = source.maxPages ?? 3;
      const config: UsaJobsSourceConfig = {
        kind: "usajobs",
        credentialMode: "runtime_required",
        apiKeyEnv: validateUsaJobsApiKeyEnvironmentName(source.apiKeyEnv),
        userAgentEnv: validateUsaJobsEmailEnvironmentName(source.userAgentEnv),
        countryPolicy: "all_locations_verified_us",
        resultsPerPage,
        maxPages,
      };
      // Run through the exact connector validator before any environment read.
      const validated = usaJobsConnector.validateConfig(config);
      return {
        source,
        connectorId: usaJobsConnector.manifest.id,
        connectorManifest: usaJobsConnector.manifest,
        mode: "discover",
        config: validated,
      };
    }
  }
}

async function collectWithFailureProgress(
  transport: ConnectorTransport,
  collect: () => Promise<ConnectorCollection>,
): Promise<ConnectorCollection> {
  try {
    const collection = await collect();
    return {
      ...collection,
      requestCount: transport.getRequestCount?.() ?? collection.requestCount,
    };
  } catch (sourceError) {
    throw new ConnectorCollectionFailure(sourceError, transport.getRequestCount?.() ?? 0);
  }
}

async function collectConnector(
  spec: ConnectorRunSpec,
  context: ResearchContext,
  fetchedAt: string,
  options: ResearchOptions,
): Promise<ConnectorCollection> {
  const fetchOptions = options.fetchImplementation === undefined ? {} : { fetchImplementation: options.fetchImplementation };
  switch (spec.config.kind) {
    case "greenhouse": {
      const config = spec.config;
      const transport = createConnectorTransport(fetchOptions);
      return collectWithFailureProgress(
        transport,
        () => greenhouseConnector.collect(
          {
            config,
            ...(spec.sourceId === undefined ? { legacyGreenhouseIncludeBlocked: true as const } : {}),
            fetchedAt,
          },
          transport,
        ),
      );
    }
    case "lever": {
      const config = spec.config;
      const transport = createConnectorTransport(fetchOptions);
      return collectWithFailureProgress(
        transport,
        () => leverConnector.collect({ config, fetchedAt }, transport),
      );
    }
    case "usajobs": {
      const config = spec.config;
      // This resolves only the two fixed named local values after all
      // configuration/profile validation. The connector never sees either
      // secret; only the host transport injects them for one request.
      const usaJobsCredentials = resolveUsaJobsRuntimeCredentials(config, options.environment ?? process.env);
      const transport = createConnectorTransport({ ...fetchOptions, usaJobsCredentials });
      return collectWithFailureProgress(
        transport,
        () => usaJobsConnector.collect({ config, researchContext: context, fetchedAt }, transport),
      );
    }
  }
}

function sourceProvenance(
  snapshot: JobSnapshot,
  observedAt: string,
  changeKind: ResearchProvenance["changeKind"],
  currentObservation?: { refreshRunId: string; sourceConfigVersionId?: string },
): ResearchProvenance {
  return {
    snapshotId: snapshot.id,
    sourceKey: snapshot.job.source.sourceKey,
    sourceType: snapshot.job.source.type,
    ...(snapshot.job.source.sourceUrl === undefined ? {} : { sourceUrl: snapshot.job.source.sourceUrl }),
    ...(snapshot.job.source.connectorId === undefined ? {} : { connectorId: snapshot.job.source.connectorId }),
    ...(currentObservation?.sourceConfigVersionId === undefined
      ? snapshot.job.source.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: snapshot.job.source.sourceConfigVersionId }
      : { sourceConfigVersionId: currentObservation.sourceConfigVersionId }),
    ...(currentObservation?.refreshRunId === undefined
      ? snapshot.job.source.refreshRunId === undefined ? {} : { refreshRunId: snapshot.job.source.refreshRunId }
      : { refreshRunId: currentObservation.refreshRunId }),
    observedAt,
    changeKind,
  };
}

function unwrapSourceError(error: unknown): unknown {
  if (error instanceof ConnectorCollectionFailure || error instanceof RecordedConnectorFailure) return error.sourceError;
  return error;
}

function sourceErrorCode(error: unknown): string {
  const sourceError = unwrapSourceError(error);
  return isCareerOpsError(sourceError) ? sourceError.code : "UNEXPECTED_SOURCE_FAILURE";
}

function refreshFailure(
  ledger: Ledger,
  spec: ConnectorRunSpec,
  startedAt: string,
  error: unknown,
  requestCount: number,
): ResearchRefreshSummary {
  const run = ledger.createRefreshRun({
    id: newId("refresh"),
    ...(spec.sourceId === undefined ? {} : { sourceId: spec.sourceId }),
    ...(spec.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: spec.sourceConfigVersionId }),
    connectorId: spec.connectorId,
    connectorVersion: spec.connectorManifest.version,
    mode: spec.mode,
    status: "failed",
    startedAt,
    completedAt: nowIso(),
    listingsObserved: 0,
    snapshotsCreated: 0,
    unchangedListings: 0,
    requestCount,
    completeInventory: false,
    errorCode: sourceErrorCode(error),
  });
  return refreshSummary(run);
}

function refreshSummary(run: SourceRefreshRun, queryPlan?: Readonly<Record<string, unknown>>): ResearchRefreshSummary {
  return {
    refreshRunId: run.id,
    ...(run.sourceId === undefined ? {} : { sourceId: run.sourceId }),
    connectorId: run.connectorId,
    connectorVersion: run.connectorVersion,
    status: run.status,
    listingsObserved: run.listingsObserved,
    snapshotsCreated: run.snapshotsCreated,
    unchangedListings: run.unchangedListings,
    requestCount: run.requestCount,
    completeInventory: run.completeInventory,
    ...(queryPlan === undefined ? {} : { queryPlan }),
  };
}

function connectorConfigFingerprint(spec: ConnectorRunSpec): string {
  // All persisted connector config is typed public metadata. Hashing it lets a
  // label/policy/config revision trigger a fresh immutable normalization while
  // keeping the report and SQLite free of any runtime credential value.
  return hashJson(spec.config);
}

function semanticJobFingerprint(job: NormalizedJob): string {
  const source = job.source;
  return hashJson({
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    country: job.country,
    ...(job.usState === undefined ? {} : { usState: job.usState }),
    ...(job.url === undefined ? {} : { url: job.url }),
    description: job.description,
    skills: job.skills,
    remote: job.remote,
    ...(job.employmentType === undefined ? {} : { employmentType: job.employmentType }),
    sponsorship: job.sponsorship,
    ...(job.salaryMinUsd === undefined ? {} : { salaryMinUsd: job.salaryMinUsd }),
    source: {
      type: source.type,
      ...(source.sourceUrl === undefined ? {} : { sourceUrl: source.sourceUrl }),
      sourceKey: source.sourceKey,
      freshness: source.freshness,
      contentHash: source.contentHash,
      detailed: source.detailed,
      ...(source.contentType === undefined ? {} : { contentType: source.contentType }),
      ...(source.attribution === undefined ? {} : { attribution: source.attribution }),
    },
  });
}

function isSemanticallyUnchanged(existing: JobSnapshot, listing: ConnectorCollection["listings"][number], spec: ConnectorRunSpec): boolean {
  const source = existing.job.source;
  return source.contentHash === listing.job.source.contentHash &&
    source.connectorId === spec.connectorId &&
    source.connectorVersion === spec.connectorManifest.version &&
    source.registryPolicyRevision === spec.connectorManifest.registryPolicyRevision &&
    source.connectorConfigFingerprint === connectorConfigFingerprint(spec) &&
    semanticJobFingerprint(existing.job) === semanticJobFingerprint(listing.job);
}

function withConnectorProvenance(
  job: NormalizedJob,
  spec: ConnectorRunSpec,
  refreshRunId: string,
): NormalizedJob {
  return {
    ...job,
    source: {
      ...job.source,
      connectorId: spec.connectorId,
      connectorVersion: spec.connectorManifest.version,
      registryPolicyRevision: spec.connectorManifest.registryPolicyRevision,
      connectorConfigFingerprint: connectorConfigFingerprint(spec),
      ...(spec.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: spec.sourceConfigVersionId }),
      refreshRunId,
    },
  };
}

/** Persist a successful connector collection with immutable snapshots/seen events. */
function persistConnectorCollection(
  ledger: Ledger,
  profileVersion: ProfileVersion,
  spec: ConnectorRunSpec,
  collection: ConnectorCollection,
  startedAt: string,
  fetchedAt: string,
): PersistedConnectorResult {
  const refreshRunId = newId("refresh");
  const seenKeys = new Set<string>();
  const candidates = collection.listings.map((listing) => {
    if (seenKeys.has(listing.identity.sourceKey)) {
      throw new CareerOpsError("LEDGER_CORRUPT", "A connector returned duplicate strict provider identities in one refresh.");
    }
    seenKeys.add(listing.identity.sourceKey);
    const existing = ledger.getLatestJobSnapshotBySourceKey(listing.identity.sourceKey);
    const changeKind: "new" | "changed" | "unchanged" = existing === undefined
      ? "new"
      : isSemanticallyUnchanged(existing, listing, spec)
        ? "unchanged"
        : "changed";
    return { listing, existing, changeKind };
  });

  const changed = candidates.filter((candidate) => candidate.changeKind !== "unchanged");
  const created = ledger.createJobSnapshots(changed.map((candidate) => ({
    job: withConnectorProvenance(candidate.listing.job, spec, refreshRunId),
    raw: candidate.listing.raw,
  })));
  const createdBySourceKey = new Map(created.map((snapshot) => [snapshot.job.source.sourceKey, snapshot]));
  const resolved = candidates.map((candidate) => {
    const snapshot = candidate.changeKind === "unchanged"
      ? candidate.existing
      : createdBySourceKey.get(candidate.listing.identity.sourceKey);
    if (snapshot === undefined) {
      throw new CareerOpsError("LEDGER_CORRUPT", "CareerOps could not resolve a persisted connector listing snapshot.");
    }
    return { ...candidate, snapshot };
  });

  const matches = resolved.map(({ snapshot }) => ({
    jobSnapshotId: snapshot.id,
    match: scoreJob(profileVersion.profile, snapshot.job),
  }));
  ledger.createMatches(profileVersion.id, matches);
  const run = ledger.createRefreshRun({
    id: refreshRunId,
    ...(spec.sourceId === undefined ? {} : { sourceId: spec.sourceId }),
    ...(spec.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: spec.sourceConfigVersionId }),
    connectorId: spec.connectorId,
    connectorVersion: spec.connectorManifest.version,
    mode: spec.mode,
    status: "success",
    startedAt,
    completedAt: nowIso(),
    listingsObserved: resolved.length,
    snapshotsCreated: created.length,
    unchangedListings: resolved.filter(({ changeKind }) => changeKind === "unchanged").length,
    requestCount: collection.requestCount,
    completeInventory: collection.complete,
  });
  ledger.recordListingObservations(run.id, resolved.map(({ listing, snapshot, changeKind }) => ({
    identityKey: listing.identity.sourceKey,
    connectorId: listing.identity.connectorId,
    providerScope: listing.identity.providerScope,
    externalId: listing.identity.externalId,
    jobSnapshotId: snapshot.id,
    contentHash: listing.job.source.contentHash,
    observedAt: fetchedAt,
    changeKind,
    parserVersion: spec.connectorManifest.version,
  })));
  ledger.recordAudit("research.completed", {
    ...(spec.sourceId === undefined ? {} : { sourceId: spec.sourceId }),
    ...(spec.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: spec.sourceConfigVersionId }),
    connectorId: spec.connectorId,
    connectorVersion: spec.connectorManifest.version,
    mode: spec.mode,
    jobsPersisted: created.length,
    listingsObserved: resolved.length,
    eligibleMatches: matches.filter(({ match }) => match.eligible).length,
  });
  return {
    rows: resolved.map(({ snapshot, changeKind }, index) => ({
      snapshot,
      match: matches[index]?.match ?? scoreJob(profileVersion.profile, snapshot.job),
      provenance: [sourceProvenance(snapshot, fetchedAt, changeKind, {
        refreshRunId: run.id,
        ...(spec.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: spec.sourceConfigVersionId }),
      })],
    })),
    refresh: refreshSummary(run, collection.queryPlan),
  };
}

async function runConnectorResearch(
  ledger: Ledger,
  profileVersion: ProfileVersion,
  context: ResearchContext,
  spec: ConnectorRunSpec,
  options: ResearchOptions,
): Promise<PersistedConnectorResult> {
  const startedAt = timestamp(options);
  let successfulRequestCount = 0;
  try {
    const collection = await collectConnector(spec, context, startedAt, options);
    successfulRequestCount = collection.requestCount;
    return persistConnectorCollection(ledger, profileVersion, spec, collection, startedAt, startedAt);
  } catch (error) {
    // Persist only a safe error class/count metadata. No provider body, query
    // string, request header, runtime API key, email, or caught error message.
    const requestCount = error instanceof ConnectorCollectionFailure ? error.requestCount : successfulRequestCount;
    const sourceError = unwrapSourceError(error);
    const refresh = refreshFailure(ledger, spec, startedAt, sourceError, requestCount);
    throw new RecordedConnectorFailure(sourceError, refresh);
  }
}

function sortRows(rows: ResearchRow[]): ResearchRow[] {
  return [...rows].sort((left, right) =>
    right.match.score - left.match.score ||
    left.snapshot.job.title.localeCompare(right.snapshot.job.title) ||
    left.snapshot.job.source.sourceKey.localeCompare(right.snapshot.job.source.sourceKey));
}

function duplicateKey(row: ResearchRow): string {
  const job = row.snapshot.job;
  // Do not use title text alone. An apparent cross-source cluster requires an
  // exact normalized company + title + location + country tuple. Remote labels
  // are often represented differently by official boards, so they remain
  // provenance rather than preventing a human-visible candidate cluster.
  return `fields:${normalizeText(job.company)}|${normalizeText(job.title)}|${normalizeText(job.location)}|${job.country}`;
}

/**
 * Conservative output-only clustering. Every source snapshot remains immutable
 * in SQLite and all member provenance stays on the representative result.
 */
export function clusterResearchRows(rows: ResearchRow[]): ResearchRow[] {
  const groups = new Map<string, ResearchRow[]>();
  for (const row of rows) {
    const key = duplicateKey(row);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  const clustered: ResearchRow[] = [];
  for (const members of groups.values()) {
    const sorted = sortRows(members);
    const connectorKinds = new Set(sorted.map((member) => member.snapshot.job.source.connectorId ?? member.snapshot.job.source.type));
    // Same-provider listings with coincident title/location can be distinct
    // requisitions. Cluster only observations from different source systems.
    if (sorted.length < 2 || connectorKinds.size < 2) {
      clustered.push(...sorted);
      continue;
    }
    const representative = sorted[0];
    if (representative === undefined) continue;
    const urls = new Set(sorted.map((member) => member.snapshot.job.source.sourceUrl).filter((value): value is string => value !== undefined));
    const allHaveSameUrl = urls.size === 1 && sorted.every((member) => member.snapshot.job.source.sourceUrl !== undefined);
    const reason: ResearchDuplicateCluster["reason"] = allHaveSameUrl
      ? "same-canonical-public-url"
      : "same-company-title-and-location";
    clustered.push({
      ...representative,
      provenance: sorted.flatMap((member) => member.provenance),
      duplicate: {
        reason,
        memberCount: sorted.length,
        sourceKeys: sorted.map((member) => member.snapshot.job.source.sourceKey),
      },
    });
  }
  return sortRows(clustered);
}

function report(
  profileVersion: ProfileVersion,
  source: ResearchScope,
  rows: ResearchRow[],
  warnings: ResearchWarning[],
  refreshes: ResearchRefreshSummary[],
): ResearchReport {
  const clustered = clusterResearchRows(rows);
  return {
    generatedAt: nowIso(),
    profileVersion: profileHeader(profileVersion),
    source,
    rows: clustered,
    warnings,
    refreshes,
    deduplication: {
      policy: "strict-provider-identity plus conservative-explainable-cross-source-clusters",
      clusteredOpportunities: rows.length - clustered.length,
    },
  };
}

async function runJobsFileResearch(ledger: Ledger, source: Extract<ResearchSource, { kind: "jobs-file" }>): Promise<ResearchReport> {
  const profileVersion = ledger.getActiveProfile();
  const inputs = await loadAndValidateJobFile(source.path);
  const fetchedAt = nowIso();
  const normalized = inputs.map((input) => normalizeFixtureJob(input, source.path, fetchedAt));
  const snapshots = ledger.createJobSnapshots(normalized.map((job, index) => ({ job, raw: inputs[index] ?? sourceRecordForJob(job) })));
  const matches = snapshots.map((snapshot) => ({ jobSnapshotId: snapshot.id, match: scoreJob(profileVersion.profile, snapshot.job) }));
  ledger.createMatches(profileVersion.id, matches);
  ledger.recordAudit("research.completed", {
    source: "jobs-file",
    jobsFile: cleanPlainText(basename(source.path)),
    jobsPersisted: snapshots.length,
    eligibleMatches: matches.filter(({ match }) => match.eligible).length,
  });
  return report(
    profileVersion,
    source,
    snapshots.map((snapshot, index) => ({
      snapshot,
      match: matches[index]?.match ?? scoreJob(profileVersion.profile, snapshot.job),
      provenance: [sourceProvenance(snapshot, fetchedAt, "local-file")],
    })),
    [],
    [],
  );
}

/**
 * Research one explicit local file or one reviewed public source. Existing
 * --jobs and --greenhouse modes remain compatible; public connectors index
 * unchanged listings as lightweight seen events rather than duplicate snapshots.
 */
export async function runResearch(ledger: Ledger, source: ResearchSource, options: ResearchOptions = {}): Promise<ResearchReport> {
  if (source.kind === "jobs-file") return runJobsFileResearch(ledger, source);
  const profileVersion = ledger.getActiveProfile();
  const spec = connectorSpecForSource(source);
  try {
    const result = await runConnectorResearch(ledger, profileVersion, researchContextForProfile(profileVersion), spec, options);
    const warnings = result.refresh.completeInventory || spec.connectorManifest.inventory !== "complete"
      ? []
      : [partialInventoryWarning(spec.connectorId)];
    return report(profileVersion, source, result.rows, warnings, [result.refresh]);
  } catch (error) {
    throw unwrapSourceError(error);
  }
}

function partialInventoryWarning(connectorId: ConnectorId, source?: ConfiguredSource): ResearchWarning {
  return {
    ...(source === undefined ? {} : { sourceId: source.sourceId, label: source.label }),
    connectorId,
    code: "SOURCE_INVENTORY_PARTIAL",
    message: "This source reached CareerOps' bounded collection limit; its local result set is partial and prior snapshots were retained.",
  };
}

function warningForSource(source: ConfiguredSource, error: unknown): ResearchWarning {
  return {
    sourceId: source.sourceId,
    connectorId: source.connectorId,
    label: source.label,
    code: sourceErrorCode(error),
    message: "This source refresh failed safely; prior local snapshots were retained and no source was marked closed.",
  };
}

/**
 * Refresh all enabled configured sources independently. A failed provider never
 * cancels successful sources, closes a listing, or exposes caught error text.
 */
export async function runResearchAll(ledger: Ledger, options: ResearchOptions = {}): Promise<ResearchReport> {
  const profileVersion = ledger.getActiveProfile();
  const context = researchContextForProfile(profileVersion);
  const enabledSources = ledger.listSources(false).filter((source) => source.state === "enabled");
  if (enabledSources.length === 0) {
    return report(profileVersion, { kind: "configured-sources", sourceCount: 0 }, [], [{
      code: "NO_ENABLED_SOURCES",
      message: "No enabled reviewed sources are configured. Add a company board with `careerops sources add` or opt into USAJOBS runtime configuration.",
    }], []);
  }

  // New source configuration rejects duplicate provider targets. Coalesce any
  // historical duplicate rows too, so opening an older ledger cannot multiply
  // outbound requests or create duplicate same-provider report rows.
  const sources: ConfiguredSource[] = [];
  const sourceByTarget = new Map<string, ConfiguredSource>();
  const warnings: ResearchWarning[] = [];
  for (const source of [...enabledSources].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.sourceId.localeCompare(left.sourceId))) {
    const target = sourceConfigurationKey(source.config);
    const existing = sourceByTarget.get(target);
    if (existing !== undefined) {
      warnings.push({
        sourceId: source.sourceId,
        connectorId: source.connectorId,
        label: source.label,
        code: "DUPLICATE_CONFIGURED_SOURCE",
        message: "This historical duplicate provider target was skipped; remove or disable it before the next refresh.",
      });
      continue;
    }
    sourceByTarget.set(target, source);
    sources.push(source);
  }
  const results = await Promise.allSettled(sources.map(async (source) => {
    const spec = connectorSpecForSource(sourceForConfigured(source), source);
    return { source, result: await runConnectorResearch(ledger, profileVersion, context, spec, options) };
  }));
  const rows: ResearchRow[] = [];
  const refreshes: ResearchRefreshSummary[] = [];
  for (const [index, result] of results.entries()) {
    const source = sources[index];
    if (source === undefined) continue;
    if (result.status === "fulfilled") {
      rows.push(...result.value.result.rows);
      const refresh = result.value.result.refresh;
      refreshes.push(refresh);
      if (!refresh.completeInventory && source.connectorId !== "usajobs.public-search.v1") {
        warnings.push(partialInventoryWarning(source.connectorId, source));
      }
    } else {
      warnings.push(warningForSource(source, result.reason));
      if (result.reason instanceof RecordedConnectorFailure) refreshes.push(result.reason.refresh);
    }
  }
  return report(profileVersion, { kind: "configured-sources", sourceCount: enabledSources.length }, rows, warnings, refreshes);
}

/** Read-only profile context for Claude/Codex orchestration; no identity/evidence is exposed. */
export function getResearchContext(ledger: Ledger): ResearchContext {
  return researchContextForProfile(ledger.getActiveProfile());
}

export interface ResearchPreview {
  context: ResearchContext;
  enabledSources: Array<{
    sourceId: string;
    sourceConfigVersionId: string;
    connectorId: ConnectorId;
    mode: "monitor" | "discover";
    label: string;
    config: Record<string, unknown>;
  }>;
  /** USAJOBS plans are derived locally and do not read runtime env values. */
  usaJobsPlans: Array<{ sourceId: string; queryPlan: ReturnType<typeof planUsaJobsQueries> }>;
}

/**
 * Local-only preflight used by skills before a network refresh. It lists the
 * selected enabled sources and exact minimized USAJOBS role/US plan, but never
 * reads a key/email environment value or calls fetch.
 */
export function getResearchPreview(ledger: Ledger): ResearchPreview {
  const context = getResearchContext(ledger);
  const enabled = ledger.listSources(false).filter((source) => source.state === "enabled");
  return {
    context,
    enabledSources: enabled.map((source) => ({
      sourceId: source.sourceId,
      sourceConfigVersionId: source.versionId,
      connectorId: source.connectorId,
      mode: source.mode,
      label: source.label,
      config: sourceConfigSummary(source.config),
    })),
    usaJobsPlans: enabled.flatMap((source) => source.config.kind === "usajobs"
      ? [{ sourceId: source.sourceId, queryPlan: planUsaJobsQueries(context, source.config) }]
      : []),
  };
}

function fit(value: string, width: number): string {
  return truncate(cleanPlainText(value), width).padEnd(width, " ");
}

function sourceLabel(source: ResearchScope): string {
  if (source.kind === "configured-sources") return `${source.sourceCount} configured reviewed source(s)`;
  switch (source.kind) {
    case "jobs-file":
      return `local file: ${cleanPlainText(basename(source.path))}`;
    case "greenhouse-public-api":
      return `Greenhouse public board API: ${cleanPlainText(source.boardToken)}`;
    case "lever-public-api":
      return `Lever public postings API: ${cleanPlainText(source.site)}`;
    case "usajobs-public-api":
      return "USAJOBS public Search API (runtime key; value never displayed)";
  }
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
    .map(({ snapshot, match, provenance, duplicate }) => {
      const blocks = match.explanation.blockers.length > 0 ? cleanPlainText(match.explanation.blockers.join("; ")) : "none";
      const matched = match.explanation.matchedEvidence.length > 0 ? cleanPlainText(match.explanation.matchedEvidence.join("; ")) : "none";
      const missing = match.explanation.missingEvidence.length > 0 ? cleanPlainText(match.explanation.missingEvidence.join("; ")) : "none";
      const sourceLines = provenance.map((entry) => `${entry.sourceType}; ${entry.sourceKey}; observed ${entry.observedAt}`).join(" | ");
      return [
        `• ${cleanPlainText(snapshot.job.company)} — ${cleanPlainText(snapshot.job.title)} [${match.score}/100, ${match.confidence}]`,
        `  blockers: ${blocks}`,
        `  matched evidence: ${matched}`,
        `  missing/unproven: ${missing}`,
        `  source provenance: ${sourceLines}`,
        ...(snapshot.job.source.attribution === undefined ? [] : [`  attribution: ${cleanPlainText(snapshot.job.source.attribution)}`]),
        ...(duplicate === undefined ? [] : [`  apparent duplicate cluster: ${duplicate.memberCount} source observations (${duplicate.reason}); none were discarded.`]),
      ].join("\n");
    })
    .join("\n");
  const warnings = report.warnings.length === 0
    ? []
    : ["", "Source warnings", ...report.warnings.map((warning) => `• ${warning.label ?? warning.connectorId ?? "source"}: ${warning.code} — ${warning.message}`)];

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
    detail || "No verified-US jobs were returned by this source.",
    ...warnings,
    "",
    "Scoring is deterministic: role 30 + skills 35 + US/location 15 + preferences 10 + authorization 10. Any hard blocker yields 0 and blocked.",
    "Cross-source clustering is conservative and output-only: strict provider identities and every provenance record remain in the local ledger.",
  ].join("\n");
}
