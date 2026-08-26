/** Reviewed Greenhouse Job Board public-listing connector. */

import type { NormalizedJob } from "../domain.js";
import { CareerOpsError } from "../errors.js";
import { extractSkills, htmlToText, looksRemote } from "../job-normalization.js";
import { assessLocation } from "../location.js";
import { canonicalPublicSourceUrl } from "../url-safety.js";
import { cleanPlainText, hashJson, nowIso, truncate } from "../utils.js";
import { createConnectorTransport } from "./http.js";
import type {
  ConnectorCollection,
  ConnectorInvocation,
  ConnectorListing,
  ExternalListingIdentity,
  GreenhouseSourceConfig,
  RegisteredGetRequest,
  SourceConnector,
} from "./types.js";

// Some established public boards (for example, Stripe) include enough public
// job-description content to exceed 1 MB. Keep a finite, conservative ceiling
// that admits those boards without making response handling unbounded.
const MAX_GREENHOUSE_BOARD_RESPONSE_BYTES = 5_000_000;
const MAX_GREENHOUSE_LISTINGS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanPlainText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function recordString(record: Record<string, unknown>, key: string): string | undefined {
  return stringValue(record[key]);
}

function greenhouseLocation(record: Record<string, unknown>): string {
  const location = record.location;
  if (isRecord(location)) {
    return recordString(location, "name") ?? "Not stated";
  }
  return "Not stated";
}

function greenhouseDepartments(record: Record<string, unknown>): string[] {
  const departments = record.departments;
  if (!Array.isArray(departments)) return [];
  return departments.flatMap((department) => {
    if (!isRecord(department)) return [];
    const name = recordString(department, "name");
    return name === undefined ? [] : [name];
  });
}

/** Validate only the token grammar documented for a public Greenhouse board URL. */
export function validateGreenhouseBoardToken(boardToken: string): string {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(boardToken)) {
    throw new CareerOpsError("INVALID_ARGUMENT", "--greenhouse must be a simple public Greenhouse board token.");
  }
  return boardToken;
}

/** Greenhouse job-post IDs are decimal IDs in the documented Job Board API path. */
export function validateGreenhouseJobId(jobId: string): string {
  if (!/^[1-9][0-9]{0,18}$/u.test(jobId)) {
    throw new CareerOpsError("INVALID_ARGUMENT", "--job-id must be a positive Greenhouse job-post ID.");
  }
  return jobId;
}

/** Keep the established spelling/casing so existing local snapshots remain addressable. */
export function greenhouseSourceKey(boardToken: string, jobId: string): string {
  return `greenhouse:${validateGreenhouseBoardToken(boardToken)}:${validateGreenhouseJobId(jobId)}`;
}

export function parseGreenhouseSourceKey(sourceKey: string): { boardToken: string; jobId: string } | undefined {
  const matched = /^greenhouse:([a-zA-Z0-9_-]{1,100}):([1-9][0-9]{0,18})$/u.exec(sourceKey);
  if (matched?.[1] === undefined || matched[2] === undefined) return undefined;
  return { boardToken: matched[1], jobId: matched[2] };
}

function greenhouseId(record: Record<string, unknown>): string | undefined {
  const id = record.id;
  // JSON numbers above Number.MAX_SAFE_INTEGER have already lost identity and
  // must never be converted into a job-post path segment.
  if (typeof id === "number" && Number.isSafeInteger(id)) return String(id);
  return typeof id === "string" ? stringValue(id) : undefined;
}

function greenhousePublicUrl(value: string | undefined, boardToken: string, index: number): string | undefined {
  if (value === undefined) return undefined;
  try {
    return canonicalPublicSourceUrl(value);
  } catch {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned a job with an unsafe public URL.", {
      boardToken,
      index,
    });
  }
}

/** Return original public board records so snapshots preserve the actual source response. */
export function greenhouseRawJobs(payload: unknown): unknown[] {
  if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse's public board response did not include a jobs array.");
  }
  if (payload.jobs.length > MAX_GREENHOUSE_LISTINGS) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned more listings than CareerOps' bounded board policy permits.");
  }
  return payload.jobs;
}

/** Normalize a Greenhouse public API response and reject malformed board payloads clearly. */
export function normalizeGreenhouseBoard(
  boardToken: string,
  payload: unknown,
  fetchedAt = nowIso(),
  companyLabel?: string,
): NormalizedJob[] {
  const safeBoardToken = validateGreenhouseBoardToken(boardToken);
  const records = greenhouseRawJobs(payload);
  const jobs: NormalizedJob[] = [];
  const sourceKeys = new Set<string>();
  for (const [index, raw] of records.entries()) {
    if (!isRecord(raw)) {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned an invalid job record.", { boardToken: safeBoardToken, index });
    }
    const id = greenhouseId(raw);
    const title = recordString(raw, "title");
    if (id === undefined || title === undefined) {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned a job without an ID or title.", { boardToken: safeBoardToken, index });
    }
    const contentHtml = recordString(raw, "content") ?? "";
    const description = truncate(htmlToText(contentHtml), 20_000);
    const location = greenhouseLocation(raw);
    const assessment = assessLocation(location);
    const absoluteUrl = greenhousePublicUrl(recordString(raw, "absolute_url"), safeBoardToken, index);
    const departmentText = greenhouseDepartments(raw).join(" ");
    let sourceKey: string;
    try {
      sourceKey = greenhouseSourceKey(safeBoardToken, id);
    } catch {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned an invalid job-post ID.", { boardToken: safeBoardToken, index });
    }
    if (sourceKeys.has(sourceKey)) {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned duplicate job-post IDs for one board.", { boardToken: safeBoardToken, index });
    }
    sourceKeys.add(sourceKey);
    const employmentType = recordString(raw, "employment_type");
    const job: NormalizedJob = {
      id: sourceKey,
      title,
      company: companyLabel === undefined ? safeBoardToken : cleanPlainText(companyLabel),
      location,
      country: assessment.country,
      ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
      description,
      skills: extractSkills(`${title} ${description} ${departmentText}`),
      remote: looksRemote(location, description, undefined),
      sponsorship: "not-specified",
      source: {
        type: "greenhouse-public-api",
        ...(absoluteUrl === undefined ? {} : { sourceUrl: absoluteUrl }),
        sourceKey,
        fetchedAt,
        freshness: "live-public-api",
        contentHash: hashJson(raw),
        detailed: description.length >= 180,
        contentType: "application/json",
      },
    };
    if (absoluteUrl !== undefined) job.url = absoluteUrl;
    if (employmentType !== undefined) job.employmentType = employmentType;
    jobs.push(job);
  }
  return jobs;
}

export function greenhouseBoardRequest(boardToken: string): RegisteredGetRequest {
  const safeBoardToken = validateGreenhouseBoardToken(boardToken);
  return {
    connectorId: "greenhouse.public-board.v1",
    route: "GET /v1/boards/{publicBoardId}/jobs?content=true",
    url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(safeBoardToken)}/jobs?content=true`,
    headers: {
      Accept: "application/json",
      "User-Agent": "CareerOps/0.1 (public-board research only)",
    },
    maxResponseBytes: MAX_GREENHOUSE_BOARD_RESPONSE_BYTES,
    timeoutMs: 15_000,
    auth: "none",
    failure: {
      code: "GREENHOUSE_FETCH_FAILED",
      unavailableMessage: "Could not reach Greenhouse's public board API.",
      responseMessage: "Greenhouse's public board API did not return jobs for that token.",
      oversizedMessage: "Greenhouse returned an oversized public-board response.",
      malformedMessage: "Greenhouse returned an unreadable public-board response.",
      safeDetails: { boardToken: safeBoardToken },
    },
  };
}

/**
 * Fetch only Greenhouse's documented public board endpoint. No credentials,
 * session cookies, login automation, or generalized job-board scraping occurs.
 */
export async function fetchGreenhouseBoard(boardToken: string, fetchImplementation: typeof fetch = fetch): Promise<unknown> {
  const payload = await createConnectorTransport({ fetchImplementation }).getJson(greenhouseBoardRequest(boardToken));
  greenhouseRawJobs(payload);
  return payload;
}

function configRecord(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Greenhouse source configuration must be a small typed object.");
  }
  return input as Record<string, unknown>;
}

function optionalLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new CareerOpsError("SOURCE_CONFIG_INVALID", "A source label must be plain text.");
  const label = cleanPlainText(value);
  if (label.length === 0 || label.length > 120) throw new CareerOpsError("SOURCE_CONFIG_INVALID", "A source label must be 1–120 plain-text characters.");
  return label;
}

export function validateGreenhouseSourceConfig(input: unknown): GreenhouseSourceConfig {
  const record = configRecord(input);
  const keys = new Set(["kind", "boardToken", "includeContent", "countryPolicy", "companyLabel"]);
  if (Object.keys(record).some((key) => !keys.has(key))) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Greenhouse source configuration contains an unsupported field.");
  }
  if (record.kind !== "greenhouse" || record.includeContent !== true || record.countryPolicy !== "all_locations_verified_us") {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Greenhouse source configuration must use the reviewed public-board policy.");
  }
  if (typeof record.boardToken !== "string") {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Greenhouse source configuration needs a public board token.");
  }
  const companyLabel = optionalLabel(record.companyLabel);
  return {
    kind: "greenhouse",
    boardToken: validateGreenhouseBoardToken(record.boardToken),
    includeContent: true,
    countryPolicy: "all_locations_verified_us",
    ...(companyLabel === undefined ? {} : { companyLabel }),
  };
}

function rawRecordBySourceKey(boardToken: string, records: unknown[]): Map<string, unknown> {
  const bySourceKey = new Map<string, unknown>();
  for (const raw of records) {
    if (!isRecord(raw)) continue;
    const id = greenhouseId(raw);
    if (id === undefined) continue;
    try {
      bySourceKey.set(greenhouseSourceKey(boardToken, id), raw);
    } catch {
      // normalizeGreenhouseBoard emits the authoritative malformed-record error.
    }
  }
  return bySourceKey;
}

function isProspectRecord(raw: unknown): boolean {
  // Greenhouse documents null internal_job_id as a prospect post. Preserve old
  // direct-normalizer compatibility when the provider omitted the field.
  return isRecord(raw) && Object.hasOwn(raw, "internal_job_id") && raw.internal_job_id === null;
}

function listingForJob(job: NormalizedJob, raw: unknown): ConnectorListing {
  const parsed = parseGreenhouseSourceKey(job.source.sourceKey);
  if (parsed === undefined) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned an invalid source identity.");
  }
  return {
    job,
    raw,
    identity: {
      sourceKey: job.source.sourceKey,
      connectorId: "greenhouse.public-board.v1",
      providerScope: parsed.boardToken,
      externalId: parsed.jobId,
    },
  };
}

export const greenhouseConnector: SourceConnector<GreenhouseSourceConfig> = {
  manifest: {
    id: "greenhouse.public-board.v1",
    version: "1.1.0",
    displayName: "Greenhouse public company board",
    modes: ["monitor"],
    inventory: "complete",
    auth: "none",
    allowedHosts: ["boards-api.greenhouse.io"],
    allowedRoutes: ["GET /v1/boards/{publicBoardId}/jobs?content=true"],
    documentationUrl: "https://developers.greenhouse.io/job-board.html#list-jobs",
    termsUrl: "https://www.greenhouse.com/legal/terms-of-use",
    accessBasis: "Documented anonymous public Job Board API GET for a known employer board token.",
    registryPolicyRevision: "2025-02-first-party-public-connectors-v2",
    rateLimit: { minIntervalMs: 500, maxPages: 1, maxResults: MAX_GREENHOUSE_LISTINGS },
  },
  validateConfig: validateGreenhouseSourceConfig,
  plan(invocation: ConnectorInvocation<GreenhouseSourceConfig>): readonly RegisteredGetRequest[] {
    return [greenhouseBoardRequest(invocation.config.boardToken)];
  },
  parse(payload: unknown, invocation: ConnectorInvocation<GreenhouseSourceConfig>): readonly ConnectorListing[] {
    const rawRecords = greenhouseRawJobs(payload);
    const rawBySourceKey = rawRecordBySourceKey(invocation.config.boardToken, rawRecords);
    const normalized = normalizeGreenhouseBoard(
      invocation.config.boardToken,
      payload,
      invocation.fetchedAt,
      invocation.config.companyLabel,
    );
    return normalized
      // Configured sources are strict US-only. The explicit legacy one-off
      // mode retains previously auditable blocked records for compatibility.
      .filter((job) => invocation.legacyGreenhouseIncludeBlocked === true || job.country === "US")
      .filter((job) => invocation.legacyGreenhouseIncludeBlocked === true || !isProspectRecord(rawBySourceKey.get(job.source.sourceKey)))
      .map((job) => listingForJob(job, rawBySourceKey.get(job.source.sourceKey) ?? { id: job.id }));
  },
  async collect(invocation, transport): Promise<ConnectorCollection> {
    const request = this.plan(invocation)[0];
    if (request === undefined) throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse did not produce a public-board request.");
    const payload = await transport.getJson(request);
    return {
      listings: this.parse(payload, invocation),
      complete: true,
      requestCount: 1,
    };
  },
  stableIdentity(listing): ExternalListingIdentity {
    return listing.identity;
  },
};
