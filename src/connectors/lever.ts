/** Reviewed Lever Postings API connector for known public employer sites. */

import type { NormalizedJob } from "../domain.js";
import { CareerOpsError } from "../errors.js";
import { extractSkills, htmlToText, looksRemote } from "../job-normalization.js";
import { assessLocation } from "../location.js";
import { canonicalPublicSourceUrl } from "../url-safety.js";
import { cleanPlainText, hashJson, nowIso, truncate } from "../utils.js";
import { createConnectorTransport, waitForConnectorInterval } from "./http.js";
import type {
  ConnectorCollection,
  ConnectorInvocation,
  ConnectorListing,
  ExternalListingIdentity,
  LeverRegion,
  LeverSourceConfig,
  RegisteredGetRequest,
  SourceConnector,
} from "./types.js";

const MAX_LEVER_RESPONSE_BYTES = 1_000_000;
const LEVER_PAGE_SIZE = 100;
const LEVER_MAX_PAGES = 10;
const MAX_LEVER_LISTINGS = LEVER_PAGE_SIZE * LEVER_MAX_PAGES;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function plain(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanPlainText(value);
  return cleaned.length === 0 ? undefined : cleaned;
}

function recordString(record: Record<string, unknown>, key: string): string | undefined {
  return plain(record[key]);
}

/** Lever documents SITE as a public path identifier, not a URL or credential. */
export function validateLeverSite(site: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/u.test(site)) {
    throw new CareerOpsError("INVALID_ARGUMENT", "--lever must be a simple public Lever site identifier.");
  }
  return site;
}

export function validateLeverPostingId(postingId: string): string {
  if (!/^[A-Za-z0-9_-]{1,180}$/u.test(postingId)) {
    throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned an invalid public posting ID.");
  }
  return postingId;
}

export function leverSourceKey(site: string, postingId: string): string {
  return `lever:${validateLeverSite(site)}:${validateLeverPostingId(postingId)}`;
}

export function parseLeverSourceKey(sourceKey: string): { site: string; postingId: string } | undefined {
  const matched = /^lever:([A-Za-z0-9_-]{1,100}):([A-Za-z0-9_-]{1,180})$/u.exec(sourceKey);
  if (matched?.[1] === undefined || matched[2] === undefined) return undefined;
  return { site: matched[1], postingId: matched[2] };
}

function leverHost(region: LeverRegion): string {
  return region === "eu" ? "api.eu.lever.co" : "api.lever.co";
}

export function leverPostingsRequest(site: string, region: LeverRegion, skip: number, limit = LEVER_PAGE_SIZE): RegisteredGetRequest {
  const safeSite = validateLeverSite(site);
  if (!Number.isInteger(skip) || skip < 0 || skip > 100_000 || !Number.isInteger(limit) || limit < 1 || limit > LEVER_PAGE_SIZE) {
    throw new CareerOpsError("INVALID_ARGUMENT", "Lever pagination values are outside CareerOps' bounded public-source policy.");
  }
  const url = new URL(`https://${leverHost(region)}/v0/postings/${encodeURIComponent(safeSite)}`);
  url.searchParams.set("mode", "json");
  url.searchParams.set("skip", String(skip));
  url.searchParams.set("limit", String(limit));
  return {
    connectorId: "lever.public-postings.v1",
    route: "GET /v0/postings/{site}?mode=json&skip={n}&limit={n}",
    url: url.toString(),
    headers: {
      Accept: "application/json",
      "User-Agent": "CareerOps/0.1 (public-board research only)",
    },
    maxResponseBytes: MAX_LEVER_RESPONSE_BYTES,
    timeoutMs: 15_000,
    auth: "none",
    failure: {
      code: "LEVER_FETCH_FAILED",
      unavailableMessage: "Could not reach Lever's documented public postings API.",
      responseMessage: "Lever's public postings API did not return a usable public result.",
      oversizedMessage: "Lever returned an oversized public postings response.",
      malformedMessage: "Lever returned an unreadable public postings response.",
      safeDetails: { site: safeSite, region },
    },
  };
}

export function leverRawPostings(payload: unknown): unknown[] {
  if (!Array.isArray(payload)) {
    throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever's public postings response did not include a JSON array.");
  }
  if (payload.length > MAX_LEVER_LISTINGS) {
    throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned more listings than CareerOps' bounded public-board policy permits.");
  }
  return payload;
}

/** Return only a non-empty set of well-formed locations for strict US filtering. */
function strictLocationsFor(record: Record<string, unknown>): string[] | undefined {
  const categories = record.categories;
  if (!isRecord(categories)) return undefined;
  const locations: string[] = [];
  if (Object.hasOwn(categories, "allLocations")) {
    if (!Array.isArray(categories.allLocations)) return undefined;
    for (const value of categories.allLocations) {
      const location = plain(value);
      if (location === undefined) return undefined;
      locations.push(location);
    }
  }
  if (Object.hasOwn(categories, "location")) {
    const location = recordString(categories, "location");
    if (location === undefined) return undefined;
    locations.push(location);
  }
  return locations.length === 0 ? undefined : locations;
}

function primaryLocation(record: Record<string, unknown>, locations: string[]): string {
  const categories = record.categories;
  if (isRecord(categories)) {
    const location = recordString(categories, "location");
    if (location !== undefined) return location;
  }
  return locations[0] ?? "Not stated";
}

function safePublicUrl(value: string | undefined, site: string, index: number): string | undefined {
  if (value === undefined) return undefined;
  try {
    return canonicalPublicSourceUrl(value);
  } catch {
    throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned a posting with an unsafe public URL.", { site, index });
  }
}

function salaryMinimum(record: Record<string, unknown>): number | undefined {
  const salaryRange = record.salaryRange;
  if (!isRecord(salaryRange)) return undefined;
  const currency = recordString(salaryRange, "currency");
  const minimum = salaryRange.min;
  return currency === "USD" && typeof minimum === "number" && Number.isFinite(minimum) && minimum >= 0 ? minimum : undefined;
}

function descriptionFor(record: Record<string, unknown>): string {
  const descriptionPlain = recordString(record, "descriptionPlain");
  if (descriptionPlain !== undefined) return truncate(descriptionPlain, 20_000);
  return truncate(htmlToText(recordString(record, "description") ?? ""), 20_000);
}

export interface LeverNormalizationOptions {
  companyLabel?: string;
}

/** Normalize only published public Lever records and retain their raw objects separately. */
export function normalizeLeverPostings(
  site: string,
  payload: unknown,
  fetchedAt = nowIso(),
  options: LeverNormalizationOptions = {},
): NormalizedJob[] {
  const safeSite = validateLeverSite(site);
  const records = leverRawPostings(payload);
  const jobs: NormalizedJob[] = [];
  const sourceKeys = new Set<string>();
  for (const [index, raw] of records.entries()) {
    if (!isRecord(raw)) {
      throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned an invalid public posting record.", { site: safeSite, index });
    }
    const id = recordString(raw, "id");
    const title = recordString(raw, "text");
    if (id === undefined || title === undefined) {
      throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned a posting without an ID or title.", { site: safeSite, index });
    }
    let sourceKey: string;
    try {
      sourceKey = leverSourceKey(safeSite, id);
    } catch {
      throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned an invalid public posting ID.", { site: safeSite, index });
    }
    if (sourceKeys.has(sourceKey)) {
      throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned duplicate public posting IDs for one site.", { site: safeSite, index });
    }
    sourceKeys.add(sourceKey);

    // Lever exposes ISO country on each published posting. Do not treat missing,
    // foreign, or mixed allLocations records as US merely because a title fits.
    if (raw.country !== "US") continue;
    const allLocations = strictLocationsFor(raw);
    if (allLocations === undefined) continue;
    const location = primaryLocation(raw, allLocations);
    // Provider `country` alone is not enough: every location string itself
    // must positively identify as US. Missing, malformed, mixed, or unknown
    // locations are excluded rather than assumed domestic.
    const assessments = allLocations.map((entry) => assessLocation(entry));
    if (assessments.some((assessment) => assessment.country !== "US")) continue;
    const assessment = assessLocation(location);
    if (assessment.country !== "US") continue;

    const description = descriptionFor(raw);
    const categories = isRecord(raw.categories) ? raw.categories : {};
    const commitment = recordString(categories, "commitment");
    const workplaceType = recordString(raw, "workplaceType");
    const hostedUrl = safePublicUrl(recordString(raw, "hostedUrl"), safeSite, index);
    const applyUrl = safePublicUrl(recordString(raw, "applyUrl"), safeSite, index);
    const publicUrl = hostedUrl ?? applyUrl;
    const job: NormalizedJob = {
      id: sourceKey,
      title,
      company: options.companyLabel === undefined ? safeSite : cleanPlainText(options.companyLabel),
      location,
      country: assessment.country,
      ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
      description,
      skills: extractSkills(`${title} ${description} ${recordString(categories, "team") ?? ""} ${recordString(categories, "department") ?? ""}`),
      remote: workplaceType?.toLowerCase() === "remote" || looksRemote(location, description, undefined),
      sponsorship: "not-specified",
      source: {
        type: "lever-public-api",
        ...(publicUrl === undefined ? {} : { sourceUrl: publicUrl }),
        sourceKey,
        fetchedAt,
        freshness: "live-public-api",
        contentHash: hashJson(raw),
        detailed: description.length >= 180,
        contentType: "application/json",
      },
    };
    if (publicUrl !== undefined) job.url = publicUrl;
    if (commitment !== undefined) job.employmentType = commitment;
    const salaryMinUsd = salaryMinimum(raw);
    if (salaryMinUsd !== undefined) job.salaryMinUsd = salaryMinUsd;
    jobs.push(job);
  }
  return jobs;
}

function configRecord(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Lever source configuration must be a small typed object.");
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

export function validateLeverSourceConfig(input: unknown): LeverSourceConfig {
  const record = configRecord(input);
  const keys = new Set(["kind", "site", "region", "countryPolicy", "companyLabel"]);
  if (Object.keys(record).some((key) => !keys.has(key))) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Lever source configuration contains an unsupported field.");
  }
  if (record.kind !== "lever" || record.countryPolicy !== "all_locations_verified_us") {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Lever source configuration must use the reviewed public-board policy.");
  }
  if (typeof record.site !== "string" || (record.region !== "global" && record.region !== "eu")) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "Lever source configuration needs a public site and global or eu region.");
  }
  const companyLabel = optionalLabel(record.companyLabel);
  return {
    kind: "lever",
    site: validateLeverSite(record.site),
    region: record.region,
    countryPolicy: "all_locations_verified_us",
    ...(companyLabel === undefined ? {} : { companyLabel }),
  };
}

function listingForJob(job: NormalizedJob, raw: unknown): ConnectorListing {
  const parsed = parseLeverSourceKey(job.source.sourceKey);
  if (parsed === undefined) throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned an invalid source identity.");
  return {
    job,
    raw,
    identity: {
      sourceKey: job.source.sourceKey,
      connectorId: "lever.public-postings.v1",
      providerScope: parsed.site,
      externalId: parsed.postingId,
    },
  };
}

function rawBySourceKey(site: string, records: unknown[]): Map<string, unknown> {
  const result = new Map<string, unknown>();
  for (const raw of records) {
    if (!isRecord(raw)) continue;
    const id = recordString(raw, "id");
    if (id === undefined) continue;
    try {
      result.set(leverSourceKey(site, id), raw);
    } catch {
      // normalizeLeverPostings produces the public-safe malformed-ID error.
    }
  }
  return result;
}

export const leverConnector: SourceConnector<LeverSourceConfig> = {
  manifest: {
    id: "lever.public-postings.v1",
    version: "1.1.0",
    displayName: "Lever public company board",
    modes: ["monitor"],
    inventory: "complete",
    auth: "none",
    allowedHosts: ["api.lever.co", "api.eu.lever.co"],
    allowedRoutes: ["GET /v0/postings/{site}?mode=json&skip={n}&limit={n}"],
    documentationUrl: "https://github.com/lever/postings-api/blob/master/README.md",
    termsUrl: "https://www.lever.co/legal/terms-of-service",
    accessBasis: "Documented anonymous public Postings API GET for a known employer SITE.",
    registryPolicyRevision: "2025-02-first-party-public-connectors-v2",
    rateLimit: { minIntervalMs: 250, maxPages: LEVER_MAX_PAGES, maxResults: MAX_LEVER_LISTINGS },
  },
  validateConfig: validateLeverSourceConfig,
  plan(invocation: ConnectorInvocation<LeverSourceConfig>): readonly RegisteredGetRequest[] {
    return [leverPostingsRequest(invocation.config.site, invocation.config.region, 0, LEVER_PAGE_SIZE)];
  },
  parse(payload: unknown, invocation: ConnectorInvocation<LeverSourceConfig>): readonly ConnectorListing[] {
    const records = leverRawPostings(payload);
    const bySourceKey = rawBySourceKey(invocation.config.site, records);
    return normalizeLeverPostings(invocation.config.site, payload, invocation.fetchedAt, {
      ...(invocation.config.companyLabel === undefined ? {} : { companyLabel: invocation.config.companyLabel }),
    }).map((job) => listingForJob(job, bySourceKey.get(job.source.sourceKey) ?? { id: job.id }));
  },
  async collect(invocation, transport): Promise<ConnectorCollection> {
    const records: unknown[] = [];
    let requestCount = 0;
    for (let page = 0; page < LEVER_MAX_PAGES; page += 1) {
      if (page > 0) await waitForConnectorInterval(this.manifest.rateLimit.minIntervalMs);
      const request = leverPostingsRequest(invocation.config.site, invocation.config.region, page * LEVER_PAGE_SIZE, LEVER_PAGE_SIZE);
      const payload = await transport.getJson(request);
      const pageRecords = leverRawPostings(payload);
      if (pageRecords.length > LEVER_PAGE_SIZE || records.length + pageRecords.length > MAX_LEVER_LISTINGS) {
        throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned more public listings than this bounded page request permits.");
      }
      requestCount += 1;
      records.push(...pageRecords);
      if (pageRecords.length < LEVER_PAGE_SIZE) break;
    }
    // Normalize once to reject duplicate IDs across pages and retain the exact
    // provider records in snapshot raw data.
    const listings = this.parse(records, invocation);
    return {
      listings,
      complete: requestCount < LEVER_MAX_PAGES || records.length < LEVER_PAGE_SIZE * LEVER_MAX_PAGES,
      requestCount,
    };
  },
  stableIdentity(listing): ExternalListingIdentity {
    return listing.identity;
  },
};

/** Convenience legacy-style fetcher for deterministic callers and tests. */
export async function fetchLeverPostings(
  site: string,
  options: { region?: LeverRegion; fetchImplementation?: typeof fetch; maxPages?: number; pageSize?: number } = {},
): Promise<unknown[]> {
  const region = options.region ?? "global";
  const pageSize = Math.max(1, Math.min(LEVER_PAGE_SIZE, Math.floor(options.pageSize ?? LEVER_PAGE_SIZE)));
  const maxPages = Math.max(1, Math.min(LEVER_MAX_PAGES, Math.floor(options.maxPages ?? LEVER_MAX_PAGES)));
  const transport = createConnectorTransport(
    options.fetchImplementation === undefined ? {} : { fetchImplementation: options.fetchImplementation },
  );
  const records: unknown[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const payload = await transport.getJson(leverPostingsRequest(site, region, page * pageSize, pageSize));
    const pageRecords = leverRawPostings(payload);
    if (pageRecords.length > pageSize || records.length + pageRecords.length > pageSize * maxPages) {
      throw new CareerOpsError("LEVER_FETCH_FAILED", "Lever returned more public listings than this bounded page request permits.");
    }
    records.push(...pageRecords);
    if (pageRecords.length < pageSize) break;
  }
  return records;
}
