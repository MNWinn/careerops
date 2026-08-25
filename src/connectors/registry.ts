/** Closed, static registry of audited first-party connectors. */

import { CareerOpsError } from "../errors.js";
import { greenhouseConnector } from "./greenhouse.js";
import { leverConnector } from "./lever.js";
import type {
  ConnectorId,
  ConnectorManifest,
  ConnectorMode,
  GreenhouseSourceConfig,
  LeverSourceConfig,
  PersistedConnectorConfig,
  SourceConnector,
  UsaJobsSourceConfig,
} from "./types.js";
import { usaJobsConnector } from "./usajobs.js";

export type AuditedConnector =
  | SourceConnector<GreenhouseSourceConfig>
  | SourceConnector<LeverSourceConfig>
  | SourceConnector<UsaJobsSourceConfig>;

function freezeConnector(connector: AuditedConnector): AuditedConnector {
  Object.freeze(connector.manifest.modes);
  Object.freeze(connector.manifest.allowedHosts);
  Object.freeze(connector.manifest.allowedRoutes);
  Object.freeze(connector.manifest.rateLimit);
  Object.freeze(connector.manifest);
  return Object.freeze(connector);
}

const CONNECTORS: readonly AuditedConnector[] = Object.freeze([
  freezeConnector(greenhouseConnector),
  freezeConnector(leverConnector),
  freezeConnector(usaJobsConnector),
]);

const BY_ID: ReadonlyMap<ConnectorId, AuditedConnector> = new Map(
  CONNECTORS.map((connector) => [connector.manifest.id, connector]),
);

/** Frozen registry metadata for source-list UI/CLI; no package loading occurs. */
export const connectorRegistry: readonly AuditedConnector[] = CONNECTORS;

export function listConnectorManifests(): readonly ConnectorManifest[] {
  return CONNECTORS.map((connector) => connector.manifest);
}

export function getConnector(connectorId: string): AuditedConnector {
  const connector = BY_ID.get(connectorId as ConnectorId);
  if (connector === undefined) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "The requested connector is not a reviewed built-in CareerOps connector.", {
      connectorId: String(connectorId).slice(0, 120),
    });
  }
  return connector;
}

export function validateConnectorConfig(connectorId: ConnectorId, input: unknown): PersistedConnectorConfig {
  switch (connectorId) {
    case "greenhouse.public-board.v1":
      return greenhouseConnector.validateConfig(input);
    case "lever.public-postings.v1":
      return leverConnector.validateConfig(input);
    case "usajobs.public-search.v1":
      return usaJobsConnector.validateConfig(input);
  }
}

export function connectorIdForConfig(config: PersistedConnectorConfig): ConnectorId {
  switch (config.kind) {
    case "greenhouse":
      return "greenhouse.public-board.v1";
    case "lever":
      return "lever.public-postings.v1";
    case "usajobs":
      return "usajobs.public-search.v1";
  }
}

export function assertConnectorMode(connectorId: ConnectorId, mode: ConnectorMode): void {
  const connector = getConnector(connectorId);
  if (!connector.manifest.modes.includes(mode)) {
    throw new CareerOpsError("SOURCE_CONFIG_INVALID", "That reviewed connector does not support the requested source mode.", {
      connectorId,
      mode,
    });
  }
}

/**
 * A guard for code review and tests: registry construction is static imports
 * only. Configuration never contains package names, URL templates, headers,
 * proxy settings, cookie jars, shell commands, scripts, or module paths.
 */
export function isFirstPartyConnectorId(value: string): value is ConnectorId {
  return BY_ID.has(value as ConnectorId);
}
