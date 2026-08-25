/**
 * Typed contracts for CareerOps' compiled, first-party listing connectors.
 *
 * These interfaces deliberately describe data and fixed public GET requests;
 * they are not a plugin API. The registry imports a closed set of reviewed
 * modules at build time. Configuration can select one of those modules, but
 * can never supply executable code, a module path, a URL template, headers,
 * cookies, proxies, or credentials.
 */

import type { NormalizedJob } from "../domain.js";
import type { CareerOpsErrorCode } from "../errors.js";
import type { ResearchContext } from "../research-context.js";

export const CONNECTOR_REGISTRY_POLICY_REVISION = "2025-02-first-party-public-connectors-v2";

export type ConnectorId =
  | "greenhouse.public-board.v1"
  | "lever.public-postings.v1"
  | "usajobs.public-search.v1";

export type ConnectorMode = "monitor" | "discover";
export type ConnectorInventory = "complete" | "query-scoped";
export type ConnectorAuth = "none" | "runtime-api-key";
export type CountryPolicy = "all_locations_verified_us";
export type LeverRegion = "global" | "eu";

export interface ConnectorManifest {
  id: ConnectorId;
  version: string;
  displayName: string;
  modes: readonly ConnectorMode[];
  inventory: ConnectorInventory;
  auth: ConnectorAuth;
  /** Exact public hosts reviewed for this compiled connector. */
  allowedHosts: readonly string[];
  /** Human-readable route descriptions, not user-configurable URL templates. */
  allowedRoutes: readonly string[];
  documentationUrl: string;
  termsUrl?: string;
  accessBasis: string;
  registryPolicyRevision: typeof CONNECTOR_REGISTRY_POLICY_REVISION;
  rateLimit: {
    minIntervalMs: number;
    maxPages: number;
    maxResults: number;
  };
}

export interface GreenhouseSourceConfig {
  kind: "greenhouse";
  /** Greenhouse's public board token; it is an identifier, never a credential. */
  boardToken: string;
  includeContent: true;
  countryPolicy: CountryPolicy;
  /** A locally chosen display label only; it does not alter the requested host. */
  companyLabel?: string;
}

export interface LeverSourceConfig {
  kind: "lever";
  /** Lever's public SITE identifier. */
  site: string;
  region: LeverRegion;
  countryPolicy: CountryPolicy;
  companyLabel?: string;
}

export interface UsaJobsSourceConfig {
  kind: "usajobs";
  /** Runtime-only credentials use CareerOps' two fixed local env references. */
  credentialMode: "runtime_required";
  apiKeyEnv: string;
  userAgentEnv: string;
  countryPolicy: CountryPolicy;
  /** Bounded aggregate refresh budget; no free-form outbound query is persisted. */
  resultsPerPage: number;
  maxPages: number;
}

export type PersistedConnectorConfig =
  | GreenhouseSourceConfig
  | LeverSourceConfig
  | UsaJobsSourceConfig;

export interface ExternalListingIdentity {
  /** Stable identity key used for strict same-provider deduplication. */
  sourceKey: string;
  connectorId: ConnectorId;
  providerScope: string;
  externalId: string;
}

export interface ConnectorListing {
  job: NormalizedJob;
  /** Reviewed/allowlisted public provider record, never headers or credentials. */
  raw: unknown;
  identity: ExternalListingIdentity;
}

export interface ConnectorCollection {
  listings: readonly ConnectorListing[];
  /** Whether a successful request represents a complete source inventory. */
  complete: boolean;
  requestCount: number;
  /** Safe, minimized request-plan description for local reporting only. */
  queryPlan?: Readonly<Record<string, unknown>>;
}

export interface ConnectorInvocation<C extends PersistedConnectorConfig> {
  config: C;
  /** A privacy-minimized, identity-free local context for discovery only. */
  researchContext?: ResearchContext;
  /** Internal compatibility switch for legacy one-off Greenhouse research only. */
  legacyGreenhouseIncludeBlocked?: true;
  fetchedAt: string;
}

export interface ConnectorRequestFailure {
  code: CareerOpsErrorCode;
  unavailableMessage: string;
  responseMessage: string;
  oversizedMessage: string;
  malformedMessage: string;
  /** Public IDs only. Never include a URL query, request header, or secret. */
  safeDetails: Readonly<Record<string, unknown>>;
}

/** A connector-produced request that the host validates and executes. */
export interface RegisteredGetRequest {
  connectorId: ConnectorId;
  /** Static named route reviewed with the connector manifest. */
  route: string;
  url: string;
  headers: Readonly<Record<string, string>>;
  maxResponseBytes: number;
  timeoutMs: number;
  auth: "none" | "usajobs-runtime";
  failure: ConnectorRequestFailure;
}

/**
 * The only network capability connectors receive. The host owns fetch, header
 * injection, route validation, response bounds, and runtime credential use.
 */
export interface ConnectorTransport {
  getJson(request: RegisteredGetRequest): Promise<unknown>;
  /** Safe count of outbound GET attempts, used only for local refresh audit metadata. */
  getRequestCount?(): number;
}

export interface SourceConnector<C extends PersistedConnectorConfig> {
  readonly manifest: ConnectorManifest;
  validateConfig(input: unknown): C;
  /** Initial request plan; pagination remains bounded by the manifest. */
  plan(invocation: ConnectorInvocation<C>): readonly RegisteredGetRequest[];
  /** Parse a bounded public response into paired normalized/raw observations. */
  parse(payload: unknown, invocation: ConnectorInvocation<C>): readonly ConnectorListing[];
  /** Collect via the host-owned transport; it may make bounded follow-up pages. */
  collect(invocation: ConnectorInvocation<C>, transport: ConnectorTransport): Promise<ConnectorCollection>;
  stableIdentity(listing: ConnectorListing): ExternalListingIdentity;
}

export interface UsaJobsRuntimeCredentials {
  /** Never serialize, log, return, or persist either runtime value. */
  readonly apiKey: string;
  readonly userAgent: string;
}
