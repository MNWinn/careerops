/** Local source-registry/index records. Configurations are versioned, not mutable. */

import type { ConnectorId, ConnectorMode, PersistedConnectorConfig } from "./connectors/types.js";

export type SourceState = "enabled" | "disabled" | "removed";
export type RefreshStatus = "success" | "failed";

export interface ConfiguredSource {
  /** Stable local source identity; a state/config change creates a new version. */
  sourceId: string;
  versionId: string;
  connectorId: ConnectorId;
  connectorVersion: string;
  mode: ConnectorMode;
  label: string;
  config: PersistedConnectorConfig;
  state: SourceState;
  createdAt: string;
}

export interface SourceRefreshRun {
  id: string;
  sourceId?: string;
  sourceConfigVersionId?: string;
  connectorId: ConnectorId;
  connectorVersion: string;
  mode: ConnectorMode;
  status: RefreshStatus;
  startedAt: string;
  completedAt: string;
  listingsObserved: number;
  snapshotsCreated: number;
  unchangedListings: number;
  requestCount: number;
  completeInventory: boolean;
  /** Safe classification only; provider bodies/headers/query values are omitted. */
  errorCode?: string;
}

export interface ListingObservationInput {
  identityKey: string;
  connectorId: ConnectorId;
  providerScope: string;
  externalId: string;
  jobSnapshotId: string;
  contentHash: string;
  observedAt: string;
  changeKind: "new" | "changed" | "unchanged";
  parserVersion: string;
}

export interface ListingObservation extends ListingObservationInput {
  id: string;
  refreshRunId: string;
}

/**
 * Canonical provider target used to prevent duplicate configured refreshes.
 * Labels, regional endpoint choices, and runtime env references are deliberately not target identity.
 */
export function sourceConfigurationKey(config: PersistedConnectorConfig): string {
  switch (config.kind) {
    case "greenhouse":
      return `greenhouse:${config.boardToken}`;
    case "lever":
      // Region changes only the reviewed endpoint host; provider identity is
      // still `lever:<site>:<posting-id>`, so concurrent regions would create
      // duplicate strict source keys and must be treated as one target.
      return `lever:${config.site}`;
    case "usajobs":
      return "usajobs:profile-derived-public-search";
  }
}

/** Public configuration summary suitable for audit/report output; it has no credential values. */
export function sourceConfigSummary(config: PersistedConnectorConfig): Record<string, unknown> {
  switch (config.kind) {
    case "greenhouse":
      return {
        kind: config.kind,
        boardToken: config.boardToken,
        countryPolicy: config.countryPolicy,
        ...(config.companyLabel === undefined ? {} : { companyLabel: config.companyLabel }),
      };
    case "lever":
      return {
        kind: config.kind,
        site: config.site,
        region: config.region,
        countryPolicy: config.countryPolicy,
        ...(config.companyLabel === undefined ? {} : { companyLabel: config.companyLabel }),
      };
    case "usajobs":
      return {
        kind: config.kind,
        credentialMode: config.credentialMode,
        apiKeyEnv: config.apiKeyEnv,
        userAgentEnv: config.userAgentEnv,
        countryPolicy: config.countryPolicy,
        resultsPerPage: config.resultsPerPage,
        maxPages: config.maxPages,
      };
  }
}
