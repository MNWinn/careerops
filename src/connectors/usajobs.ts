/** Reviewed USAJOBS public Search API connector with runtime-only credentials. */

import type { NormalizedJob } from "../domain.js";
import { CareerOpsError } from "../errors.js";
import { extractSkills, looksRemote } from "../job-normalization.js";
import { assessLocation } from "../location.js";
import type { ResearchContext } from "../research-context.js";
import { canonicalPublicSourceUrl } from "../url-safety.js";
import { cleanPlainText, hashJson, nowIso, uniqueStrings } from "../utils.js";
import { waitForConnectorInterval } from "./http.js";
import type {
  ConnectorCollection,
  ConnectorInvocation,
  ConnectorListing,
  ExternalListingIdentity,
  RegisteredGetRequest,
  SourceConnector,
  UsaJobsSourceConfig,
} from "./types.js";

const MAX_USAJOBS_RESPONSE_BYTES = 1_000_000;
const DEFAULT_RESULTS_PER_PAGE = 50;
const DEFAULT_MAX_PAGES = 3;
const MAX_USAJOBS_RESULTS = 500;
const MAX_ROLE_QUERIES = 5;

/** The only local process-environment references USAJOBS can use. */
export const CAREEROPS_USAJOBS_API_KEY_ENV = "CAREEROPS_USAJOBS_API_KEY";
export const CAREEROPS_USAJOBS_EMAIL_ENV = "CAREEROPS_USAJOBS_EMAIL";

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

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]+$/u.test(value)) return Number(value);
  return undefined;
}

/**
 * USAJOBS uses fixed dedicated env references rather than arbitrary uppercase
 * names, so a configuration cannot turn another local secret into an outbound
 * Authorization-Key header.
 */
function validateUsaJobsEnvironmentName(value: string, expected: string, label: string): string {
  if (value !== expected) {
    throw new CareerOpsError(
      "SOURCE_CONFIG_INVALID",
      `${label} must be the dedicated ${expected} environment-variable name; arbitrary local secret names are not accepted.`,
    );
  }
  return expected;
}

export function validateUsaJobsApiKeyEnvironmentName(value: string): string {
  return validateUsaJobsEnvironmentName(value, CAREEROPS_USAJOBS_API_KEY_ENV, "USAJOBS apiKeyEnv");
}

export function validateUsaJobsEmailEnvironmentName(value: string): string {
  return validateUsaJobsEnvironmentName(value, CAREEROPS_USAJOBS_EMAIL_ENV, "USAJOBS userAgentEnv");
}

function configRecord(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new CareerOpsError("SOURCE_CONFIG_INVALID", "USAJOBS source configuration must be a small typed object.");
  return input;
}

function boundedNumber(value: unknown, fallback: number, label: string, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", `${label} must be a bounded positive integer.`);
  }
  return value;
}

/** Validate a serializable USAJOBS configuration without reading any env value. */
export function validateUsaJobsSourceConfig(input: unknown): UsaJobsSourceConfig {
  const record = configRecord(input);
  const keys = new Set(["kind", "credentialMode", "apiKeyEnv", "userAgentEnv", "countryPolicy", "resultsPerPage", "maxPages"]);
  if (Object.keys(record).some((key) => !keys.has(key))) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "USAJOBS source configuration contains an unsupported field.");
  }
  if (record.kind !== "usajobs" || record.credentialMode !== "runtime_required" || record.countryPolicy !== "all_locations_verified_us") {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "USAJOBS must use the reviewed runtime-only public-search policy.");
  }
  if (typeof record.apiKeyEnv !== "string" || typeof record.userAgentEnv !== "string") {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "USAJOBS needs environment-variable names for its runtime API key and registered email.");
  }
  const resultsPerPage = boundedNumber(record.resultsPerPage, DEFAULT_RESULTS_PER_PAGE, "USAJOBS resultsPerPage", 500);
  const maxPages = boundedNumber(record.maxPages, DEFAULT_MAX_PAGES, "USAJOBS maxPages", 10);
  if (resultsPerPage * maxPages > MAX_USAJOBS_RESULTS) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", `USAJOBS result bounds may not exceed ${MAX_USAJOBS_RESULTS} records per refresh.`);
  }
  const apiKeyEnv = validateUsaJobsApiKeyEnvironmentName(record.apiKeyEnv);
  const userAgentEnv = validateUsaJobsEmailEnvironmentName(record.userAgentEnv);
  return {
    kind: "usajobs",
    credentialMode: "runtime_required",
    apiKeyEnv,
    userAgentEnv,
    countryPolicy: "all_locations_verified_us",
    resultsPerPage,
    maxPages,
  };
}

export interface UsaJobsQuery {
  positionTitle: string;
  whoMayApply: "Public";
  locationName: "United States";
  remoteIndicator?: true;
  resultsPerPage: number;
}

export interface UsaJobsQueryPlan {
  source: "active-profile-minimized-context";
  usOnly: true;
  allowedStates: string[];
  remotePreference: ResearchContext["remotePreference"];
  queries: UsaJobsQuery[];
}

/**
 * Deterministically derive the only outbound USAJOBS fields from target roles
 * and US constraints. Skills/evidence/identity/contact data are not sent.
 */
export function planUsaJobsQueries(context: ResearchContext, config: UsaJobsSourceConfig): UsaJobsQueryPlan {
  if (context.usOnly !== true) {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS discovery is available only for a US-only active profile.");
  }
  // maxPages is an aggregate request budget, so plan no more initial role
  // queries than can be safely requested in this one explicit refresh.
  const roles = uniqueStrings(context.targetRoles.map((role) => cleanPlainText(role).slice(0, 120)))
    .slice(0, Math.min(MAX_ROLE_QUERIES, config.maxPages));
  if (roles.length === 0) {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "The active profile has no target roles for USAJOBS discovery.");
  }
  return {
    source: "active-profile-minimized-context",
    usOnly: true,
    allowedStates: uniqueStrings(context.allowedStates).slice(0, 56),
    remotePreference: context.remotePreference,
    queries: roles.map((positionTitle) => ({
      positionTitle,
      whoMayApply: "Public",
      // Public eligibility is not a country filter. Request a US location and
      // still verify every returned PositionLocation locally below.
      locationName: "United States",
      ...(context.remotePreference === "required" ? { remoteIndicator: true as const } : {}),
      resultsPerPage: config.resultsPerPage,
    })),
  };
}

export const buildUsaJobsQueryPlan = planUsaJobsQueries;

export function usaJobsSearchRequest(query: UsaJobsQuery, page: number): RegisteredGetRequest {
  if (!Number.isInteger(page) || page < 1 || page > 10_000) {
    throw new CareerOpsError("INVALID_ARGUMENT", "USAJOBS page must be a bounded positive integer.");
  }
  const url = new URL("https://data.usajobs.gov/api/Search");
  url.searchParams.set("WhoMayApply", query.whoMayApply);
  url.searchParams.set("Fields", "Min");
  url.searchParams.set("PositionTitle", query.positionTitle);
  url.searchParams.set("LocationName", query.locationName);
  if (query.remoteIndicator === true) url.searchParams.set("RemoteIndicator", "true");
  url.searchParams.set("ResultsPerPage", String(query.resultsPerPage));
  url.searchParams.set("Page", String(page));
  return {
    connectorId: "usajobs.public-search.v1",
    route: "GET /api/Search with reviewed public filters",
    url: url.toString(),
    headers: { Accept: "application/json" },
    maxResponseBytes: MAX_USAJOBS_RESPONSE_BYTES,
    timeoutMs: 15_000,
    auth: "usajobs-runtime",
    failure: {
      code: "USAJOBS_FETCH_FAILED",
      unavailableMessage: "Could not reach the official USAJOBS Search API.",
      responseMessage: "USAJOBS Search did not return a usable public result.",
      oversizedMessage: "USAJOBS returned an oversized public search response.",
      malformedMessage: "USAJOBS returned an unreadable public search response.",
      safeDetails: { source: "usajobs" },
    },
  };
}

function searchResult(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload) || !isRecord(payload.SearchResult)) {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS Search response did not include SearchResult.");
  }
  return payload.SearchResult;
}

function searchItems(payload: unknown): unknown[] {
  const result = searchResult(payload);
  if (!Array.isArray(result.SearchResultItems)) {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS Search response did not include public result items.");
  }
  return result.SearchResultItems;
}

function pageCount(payload: unknown): number {
  const result = searchResult(payload);
  const userArea = result.UserArea;
  if (!isRecord(userArea)) return 1;
  const count = positiveInteger(userArea.NumberOfPages);
  return count === undefined || count < 1 ? 1 : Math.min(10_000, count);
}

export function validateUsaJobsObjectId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,180}$/u.test(value)) {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an invalid public listing identity.");
  }
  return value;
}

export function usaJobsSourceKey(matchedObjectId: string): string {
  return `usajobs:${validateUsaJobsObjectId(matchedObjectId)}`;
}

export function parseUsaJobsSourceKey(sourceKey: string): { matchedObjectId: string } | undefined {
  const matched = /^usajobs:([A-Za-z0-9_-]{1,180})$/u.exec(sourceKey);
  return matched?.[1] === undefined ? undefined : { matchedObjectId: matched[1] };
}

interface UsaJobsLocation {
  name: string;
  country?: string;
}

/**
 * Preserve only documented display fields from a provider result. This is a
 * boundary, not merely presentation cleanup: unknown response fields never
 * reach raw snapshots, reports, hashes, or SQLite.
 */
function publicUsaJobsResult(raw: Record<string, unknown>): Record<string, unknown> {
  const descriptor = isRecord(raw.MatchedObjectDescriptor) ? raw.MatchedObjectDescriptor : undefined;
  const text = (value: unknown, maximum = 20_000): string | undefined => {
    const valueText = plain(value);
    return valueText === undefined ? undefined : valueText.slice(0, maximum);
  };
  const copyText = (record: Record<string, unknown> | undefined, key: string, maximum?: number): string | undefined =>
    record === undefined ? undefined : text(record[key], maximum);
  const locations = Array.isArray(descriptor?.PositionLocation)
    ? descriptor.PositionLocation.map((entry) => {
      if (!isRecord(entry)) return {};
      const location: Record<string, unknown> = {};
      const name = text(entry.LocationName, 500);
      const country = text(entry.CountryCode, 120);
      if (name !== undefined) location.LocationName = name;
      if (country !== undefined) location.CountryCode = country;
      else if (Object.hasOwn(entry, "CountryCode")) location.CountryCode = null;
      return location;
    })
    : [];
  const schedules = Array.isArray(descriptor?.PositionSchedule)
    ? descriptor.PositionSchedule.map((entry) => {
      if (!isRecord(entry)) return {};
      const name = text(entry.Name, 300);
      return name === undefined ? {} : { Name: name };
    })
    : [];
  const remuneration = Array.isArray(descriptor?.PositionRemuneration)
    ? descriptor.PositionRemuneration.map((entry) => {
      if (!isRecord(entry)) return {};
      const retained: Record<string, unknown> = {};
      const currency = text(entry.CurrencyCode, 32);
      const interval = text(entry.RateIntervalCode, 80);
      if (currency !== undefined) retained.CurrencyCode = currency;
      if (interval !== undefined) retained.RateIntervalCode = interval;
      if (typeof entry.MinimumRange === "number" && Number.isFinite(entry.MinimumRange)) retained.MinimumRange = entry.MinimumRange;
      else if (typeof entry.MinimumRange === "string") retained.MinimumRange = entry.MinimumRange.slice(0, 80);
      return retained;
    })
    : [];
  const details = isRecord(descriptor?.UserArea) && isRecord(descriptor.UserArea.Details)
    ? descriptor.UserArea.Details
    : undefined;
  const publicDetails: Record<string, unknown> = {};
  const majorDuties = copyText(details, "MajorDuties");
  if (majorDuties !== undefined) publicDetails.MajorDuties = majorDuties;
  if (details?.IsRemote === true) publicDetails.IsRemote = true;
  const publicDescriptor: Record<string, unknown> = {
    PositionLocation: locations,
    PositionSchedule: schedules,
    PositionRemuneration: remuneration,
  };
  for (const [key, maximum] of [
    ["PositionTitle", 500],
    ["PositionURI", 2_000],
    ["OrganizationName", 500],
    ["DepartmentName", 500],
    ["QualificationSummary", 20_000],
  ] as const) {
    const value = copyText(descriptor, key, maximum);
    if (value !== undefined) publicDescriptor[key] = value;
  }
  if (Array.isArray(descriptor?.ApplyURI)) {
    publicDescriptor.ApplyURI = descriptor.ApplyURI.flatMap((entry) => {
      const value = text(entry, 2_000);
      return value === undefined ? [] : [value];
    });
  } else {
    const apply = copyText(descriptor, "ApplyURI", 2_000);
    if (apply !== undefined) publicDescriptor.ApplyURI = apply;
  }
  if (Object.keys(publicDetails).length > 0) publicDescriptor.UserArea = { Details: publicDetails };

  const publicResult: Record<string, unknown> = { MatchedObjectDescriptor: publicDescriptor };
  if (typeof raw.MatchedObjectId === "number" && Number.isSafeInteger(raw.MatchedObjectId)) {
    publicResult.MatchedObjectId = raw.MatchedObjectId;
  } else {
    const objectId = text(raw.MatchedObjectId, 180);
    if (objectId !== undefined) publicResult.MatchedObjectId = objectId;
  }
  return publicResult;
}

/** Reject an entire listing if any provider location entry is missing or malformed. */
function strictLocationsFrom(value: unknown): UsaJobsLocation[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const locations: UsaJobsLocation[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const name = recordString(entry, "LocationName");
    const hasCountry = Object.hasOwn(entry, "CountryCode");
    const country = recordString(entry, "CountryCode");
    if (name === undefined || (hasCountry && country === undefined)) return undefined;
    locations.push({ name, ...(country === undefined ? {} : { country }) });
  }
  return locations;
}

function firstPublicUrl(descriptor: Record<string, unknown>): string | undefined {
  const position = recordString(descriptor, "PositionURI");
  const apply = descriptor.ApplyURI;
  const applyFirst = Array.isArray(apply) ? plain(apply[0]) : plain(apply);
  const candidate = position ?? applyFirst;
  if (candidate === undefined) return undefined;
  try {
    return canonicalPublicSourceUrl(candidate);
  } catch {
    throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an unsafe public listing URL.");
  }
}

function descriptionFor(descriptor: Record<string, unknown>): string {
  const qualification = recordString(descriptor, "QualificationSummary") ?? "";
  const details = descriptor.UserArea;
  if (!isRecord(details) || !isRecord(details.Details)) return qualification;
  const majorDuties = recordString(details.Details, "MajorDuties") ?? "";
  return cleanPlainText(`${qualification} ${majorDuties}`).slice(0, 20_000);
}

function employmentTypeFor(descriptor: Record<string, unknown>): string | undefined {
  const schedule = descriptor.PositionSchedule;
  if (!Array.isArray(schedule)) return undefined;
  for (const entry of schedule) {
    if (!isRecord(entry)) continue;
    const name = recordString(entry, "Name");
    if (name !== undefined) return name;
  }
  return undefined;
}

function salaryMinimumFor(descriptor: Record<string, unknown>): number | undefined {
  const remuneration = descriptor.PositionRemuneration;
  if (!Array.isArray(remuneration)) return undefined;
  for (const entry of remuneration) {
    if (!isRecord(entry)) continue;
    const currency = recordString(entry, "CurrencyCode");
    const minimum = entry.MinimumRange;
    const interval = recordString(entry, "RateIntervalCode");
    const number = typeof minimum === "number" ? minimum : typeof minimum === "string" ? Number(minimum) : Number.NaN;
    if (currency === "USD" && Number.isFinite(number) && number >= 0 && (interval === "PA" || interval === "Per Annum" || interval === undefined)) {
      return number;
    }
  }
  return undefined;
}

function isRemoteDescriptor(descriptor: Record<string, unknown>, location: string, description: string): boolean {
  const userArea = descriptor.UserArea;
  const details = isRecord(userArea) && isRecord(userArea.Details) ? userArea.Details : undefined;
  const remote = details?.IsRemote;
  return remote === true || looksRemote(location, description, undefined);
}

/** Normalize strictly verified-US USAJOBS result items into allowlisted raw snapshots. */
function normalizeUsaJobsListings(payload: unknown, fetchedAt = nowIso()): ConnectorListing[] {
  const items = searchItems(payload);
  const listings: ConnectorListing[] = [];
  const sourceKeys = new Set<string>();
  for (const [index, incoming] of items.entries()) {
    if (!isRecord(incoming) || !isRecord(incoming.MatchedObjectDescriptor)) {
      throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an invalid public result item.", { index });
    }
    const raw = publicUsaJobsResult(incoming);
    const objectIdRaw = raw.MatchedObjectId;
    const objectId = typeof objectIdRaw === "number" && Number.isSafeInteger(objectIdRaw)
      ? String(objectIdRaw)
      : plain(objectIdRaw);
    const descriptor = raw.MatchedObjectDescriptor;
    if (!isRecord(descriptor)) {
      throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an invalid public result item.", { index });
    }
    const title = recordString(descriptor, "PositionTitle");
    if (objectId === undefined || title === undefined) {
      throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned a listing without a public ID or title.", { index });
    }
    let sourceKey: string;
    try {
      sourceKey = usaJobsSourceKey(objectId);
    } catch {
      throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an invalid public listing identity.", { index });
    }
    if (sourceKeys.has(sourceKey)) {
      throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned duplicate public listing identities in one result page.", { index });
    }
    sourceKeys.add(sourceKey);

    const locations = strictLocationsFrom(descriptor.PositionLocation);
    // USAJOBS has no country query filter. Include only records where every
    // exposed position location positively resolves to the United States.
    if (locations === undefined || locations.some((entry) => assessLocation(entry.name, entry.country).country !== "US")) continue;
    const location = locations.map((entry) => entry.name).join("; ");
    const assessment = assessLocation(locations[0]?.name ?? "", locations[0]?.country);
    if (assessment.country !== "US") continue;
    const description = descriptionFor(descriptor);
    const publicUrl = firstPublicUrl(descriptor);
    const company = recordString(descriptor, "OrganizationName") ?? recordString(descriptor, "DepartmentName") ?? "USAJOBS";
    const job: NormalizedJob = {
      id: sourceKey,
      title,
      company,
      location,
      country: "US",
      ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
      description,
      skills: extractSkills(`${title} ${description}`),
      remote: isRemoteDescriptor(descriptor, location, description),
      sponsorship: "not-specified",
      source: {
        type: "usajobs-public-api",
        ...(publicUrl === undefined ? {} : { sourceUrl: publicUrl }),
        sourceKey,
        fetchedAt,
        freshness: "live-public-api",
        contentHash: hashJson(raw),
        detailed: description.length >= 180,
        contentType: "application/json",
        attribution: "USAJOBS",
      },
    };
    if (publicUrl !== undefined) job.url = publicUrl;
    const employmentType = employmentTypeFor(descriptor);
    if (employmentType !== undefined) job.employmentType = employmentType;
    const salaryMinUsd = salaryMinimumFor(descriptor);
    if (salaryMinUsd !== undefined) job.salaryMinUsd = salaryMinUsd;
    listings.push(listingForJob(job, raw));
  }
  return listings;
}

/** Public normalizer retaining only allowlisted USAJOBS display fields. */
export function normalizeUsaJobsSearch(payload: unknown, fetchedAt = nowIso()): NormalizedJob[] {
  return normalizeUsaJobsListings(payload, fetchedAt).map((listing) => listing.job);
}

function listingForJob(job: NormalizedJob, raw: unknown): ConnectorListing {
  const parsed = parseUsaJobsSourceKey(job.source.sourceKey);
  if (parsed === undefined) throw new CareerOpsError("USAJOBS_FETCH_FAILED", "USAJOBS returned an invalid source identity.");
  return {
    job,
    raw,
    identity: {
      sourceKey: job.source.sourceKey,
      connectorId: "usajobs.public-search.v1",
      providerScope: "public-search",
      externalId: parsed.matchedObjectId,
    },
  };
}

function planFromInvocation(invocation: ConnectorInvocation<UsaJobsSourceConfig>, config = validateUsaJobsSourceConfig(invocation.config)): UsaJobsQueryPlan {
  if (invocation.researchContext === undefined) {
    throw new CareerOpsError("PROFILE_REQUIRED", "USAJOBS discovery needs an active local profile to derive a minimized query plan.");
  }
  return planUsaJobsQueries(invocation.researchContext, config);
}

function assertUsaJobsPageBounds(payload: unknown, requestedResults: number, remainingResults: number): number {
  const count = searchItems(payload).length;
  if (count > requestedResults || count > remainingResults) {
    throw new CareerOpsError(
      "USAJOBS_FETCH_FAILED",
      "USAJOBS returned more public results than this bounded request permits.",
    );
  }
  return count;
}

export const usaJobsConnector: SourceConnector<UsaJobsSourceConfig> = {
  manifest: {
    id: "usajobs.public-search.v1",
    version: "1.1.0",
    displayName: "USAJOBS public search",
    modes: ["discover"],
    inventory: "query-scoped",
    auth: "runtime-api-key",
    allowedHosts: ["data.usajobs.gov"],
    allowedRoutes: ["GET /api/Search with WhoMayApply=Public, Fields=Min, bounded Page/ResultsPerPage"],
    documentationUrl: "https://developer.usajobs.gov/api-reference/get-api-search",
    termsUrl: "https://developer.usajobs.gov/terms",
    accessBasis: "Official Search API using a candidate/company-owned runtime key; allowlisted display values retain USAJOBS attribution.",
    registryPolicyRevision: "2025-02-first-party-public-connectors-v2",
    rateLimit: { minIntervalMs: 500, maxPages: 10, maxResults: MAX_USAJOBS_RESULTS },
  },
  validateConfig: validateUsaJobsSourceConfig,
  plan(invocation: ConnectorInvocation<UsaJobsSourceConfig>): readonly RegisteredGetRequest[] {
    const plan = planFromInvocation(invocation);
    return plan.queries.map((query) => usaJobsSearchRequest(query, 1));
  },
  parse(payload: unknown, invocation: ConnectorInvocation<UsaJobsSourceConfig>): readonly ConnectorListing[] {
    return normalizeUsaJobsListings(payload, invocation.fetchedAt);
  },
  async collect(invocation, transport): Promise<ConnectorCollection> {
    const config = validateUsaJobsSourceConfig(invocation.config);
    const queryPlan = planFromInvocation(invocation, config);
    const listings: ConnectorListing[] = [];
    const seenSourceKeys = new Set<string>();
    const states = queryPlan.queries.map((query) => ({ query, nextPage: 1, pagesToFetch: 1 }));
    let requestCount = 0;
    let remainingResults = this.manifest.rateLimit.maxResults;

    // Round-robin queries so a multi-role profile gets one bounded first page
    // per role before any role can consume later-page budget. maxPages is a
    // source-wide request budget, not a multiplier per target role.
    while (requestCount < config.maxPages && remainingResults > 0) {
      let progressed = false;
      for (const state of states) {
        if (requestCount >= config.maxPages || remainingResults === 0) break;
        if (state.nextPage > state.pagesToFetch) continue;
        if (requestCount > 0) await waitForConnectorInterval(this.manifest.rateLimit.minIntervalMs);
        const requestedResults = Math.min(state.query.resultsPerPage, remainingResults);
        const request = usaJobsSearchRequest({ ...state.query, resultsPerPage: requestedResults }, state.nextPage);
        const payload = await transport.getJson(request);
        requestCount += 1;
        const pageItems = assertUsaJobsPageBounds(payload, requestedResults, remainingResults);
        remainingResults -= pageItems;
        state.pagesToFetch = pageCount(payload);
        for (const listing of this.parse(payload, invocation)) {
          // A query-scoped role can overlap another target role. Keep one exact
          // provider identity while source-level provenance records every run.
          if (!seenSourceKeys.has(listing.identity.sourceKey)) {
            seenSourceKeys.add(listing.identity.sourceKey);
            listings.push(listing);
          }
        }
        state.nextPage += 1;
        progressed = true;
      }
      if (!progressed) break;
    }
    return {
      listings,
      complete: false,
      requestCount,
      queryPlan: {
        source: queryPlan.source,
        usOnly: queryPlan.usOnly,
        allowedStates: queryPlan.allowedStates,
        remotePreference: queryPlan.remotePreference,
        // No exact URL/query string is placed in a report/audit; role titles are
        // shown only as the user-approved local query-plan preview.
        positionTitles: queryPlan.queries.map((query) => query.positionTitle),
        queryCount: queryPlan.queries.length,
        requestBudget: config.maxPages,
        resultBudget: this.manifest.rateLimit.maxResults,
      },
    };
  },
  stableIdentity(listing): ExternalListingIdentity {
    return listing.identity;
  },
};
