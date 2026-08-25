import { DatabaseSync } from "node:sqlite";

import type {
  ApplicationPacket,
  ApplicationPacketRecord,
  AuditEvent,
  JobSnapshot,
  MatchResult,
  NormalizedJob,
  ProfileInput,
  ProfileVersion,
  StoredEvidenceCard,
  StoredMatch,
} from "./domain.js";
import type {
  StoredGreenhouseAttempt,
  StoredGreenhouseConsent,
  StoredGreenhouseFormSnapshot,
  StoredGreenhouseManifest,
  StoredGreenhouseOutcome,
} from "./submission-types.js";
import { CareerOpsError, redactSensitiveDetails } from "./errors.js";
import { assertConnectorMode, getConnector, validateConnectorConfig } from "./connectors/registry.js";
import type { ConnectorId, ConnectorMode, PersistedConnectorConfig } from "./connectors/types.js";
import type { ConfiguredSource, ListingObservation, ListingObservationInput, SourceRefreshRun, SourceState } from "./sources.js";
import { sourceConfigurationKey, sourceConfigSummary } from "./sources.js";
import { validateGreenhouseBoardToken, validateGreenhouseJobId } from "./jobs.js";
import { GREENHOUSE_FORM_POLICY_VERSION, GREENHOUSE_FORM_SAFETY_CATEGORIES } from "./submission-types.js";
import { cleanPlainText, newId, nowIso, hashJson } from "./utils.js";
import { validateProfile } from "./validation.js";

type SqlRow = Record<string, unknown>;

/**
 * Node 22.5's experimental node:sqlite returns an object whose selected columns
 * are all null for a no-row StatementSync.get(), while newer Node versions
 * return undefined. Normalize that provider difference at every optional lookup.
 */
function isAbsentOptionalRow(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const values = Object.values(value);
  return values.length > 0 && values.every((entry) => entry === null);
}

function asRow(value: unknown, subject: string): SqlRow {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as SqlRow;
  }
  throw new CareerOpsError("LEDGER_CORRUPT", `Ledger ${subject} record has an invalid shape.`);
}

function requiredString(row: SqlRow, key: string, subject: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new CareerOpsError("LEDGER_CORRUPT", `Ledger ${subject}.${key} is missing or invalid.`);
  }
  return value;
}

function requiredNumber(row: SqlRow, key: string, subject: string): number {
  const value = row[key];
  if (typeof value !== "number") {
    throw new CareerOpsError("LEDGER_CORRUPT", `Ledger ${subject}.${key} is missing or invalid.`);
  }
  return value;
}

function parseJson(value: string, subject: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new CareerOpsError("LEDGER_CORRUPT", `Ledger ${subject} contains invalid JSON.`);
  }
}

function asNormalizedJob(value: unknown): NormalizedJob {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger job snapshot has an invalid normalized job.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.title !== "string" ||
    typeof record.company !== "string" ||
    typeof record.location !== "string" ||
    typeof record.description !== "string" ||
    !Array.isArray(record.skills) ||
    typeof record.remote !== "boolean" ||
    typeof record.source !== "object" ||
    record.source === null
  ) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger job snapshot is missing required normalized fields.");
  }
  return value as NormalizedJob;
}

function asMatchResult(value: unknown): MatchResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger match has an invalid explanation.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.score !== "number" ||
    typeof record.confidence !== "string" ||
    typeof record.eligible !== "boolean" ||
    record.explanation === null ||
    typeof record.explanation !== "object"
  ) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger match is missing required fields.");
  }
  return value as MatchResult;
}

function asStringArray(value: unknown, subject: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new CareerOpsError("LEDGER_CORRUPT", `Ledger ${subject} is invalid.`);
  }
  return value;
}

const GREENHOUSE_CATEGORY_SET = new Set<string>(GREENHOUSE_FORM_SAFETY_CATEGORIES);
const OPAQUE_ID_PATTERN = /^(?:form|manifest|consent|attempt)_[0-9a-f-]{36}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const HTTP_STATUS_CLASS_PATTERN = /^[1-5]xx$/u;

function invalidGreenhouseRecord(): never {
  throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse private metadata is invalid and was not recorded.");
}

function assertOpaqueGreenhouseId(value: string, prefix: "form" | "manifest" | "consent" | "attempt"): void {
  if (!OPAQUE_ID_PATTERN.test(value) || !value.startsWith(`${prefix}_`)) invalidGreenhouseRecord();
}

function assertSha256Reference(value: string): void {
  if (!SHA256_PATTERN.test(value)) invalidGreenhouseRecord();
}

function assertNonNegativeCount(value: number): void {
  if (!Number.isInteger(value) || value < 0) invalidGreenhouseRecord();
}

function assertGreenhouseFormSnapshotRecord(record: StoredGreenhouseFormSnapshot): void {
  assertOpaqueGreenhouseId(record.id, "form");
  if (!/^packet_[0-9a-f-]{36}$/u.test(record.packetId) || !/^job_[0-9a-f-]{36}$/u.test(record.jobSnapshotId)) {
    invalidGreenhouseRecord();
  }
  let boardToken: string;
  let jobPostId: string;
  try {
    boardToken = validateGreenhouseBoardToken(record.boardToken);
    jobPostId = validateGreenhouseJobId(record.jobPostId);
  } catch {
    invalidGreenhouseRecord();
  }
  const expectedEndpoint = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(jobPostId)}`;
  if (record.endpoint !== expectedEndpoint) invalidGreenhouseRecord();
  for (const value of [record.packetHash, record.jobContentHash, record.jobDetailHash, record.schemaHash]) {
    assertSha256Reference(value);
  }
  if (record.policyVersion !== GREENHOUSE_FORM_POLICY_VERSION || (record.safetyStatus !== "preparable" && record.safetyStatus !== "manual-required")) {
    invalidGreenhouseRecord();
  }
  if (!Array.isArray(record.categories) || record.categories.some((category) => !GREENHOUSE_CATEGORY_SET.has(category))) {
    invalidGreenhouseRecord();
  }
  if (record.safetyStatus === "preparable" && record.categories.length !== 0) invalidGreenhouseRecord();
  assertNonNegativeCount(record.fieldCount);
  assertNonNegativeCount(record.requiredFieldCount);
}

function assertGreenhouseManifestRecord(record: StoredGreenhouseManifest): void {
  assertOpaqueGreenhouseId(record.id, "manifest");
  if (
    !/^form_[0-9a-f-]{36}$/u.test(record.formSnapshotId) ||
    !/^packet_[0-9a-f-]{36}$/u.test(record.packetId) ||
    !/^profile_[0-9a-f-]{36}$/u.test(record.profileVersionId)
  ) {
    invalidGreenhouseRecord();
  }
  for (const value of [record.profileReference, record.dataReference, record.requestReference]) {
    assertSha256Reference(value);
  }
  assertNonNegativeCount(record.fieldCount);
  assertNonNegativeCount(record.attachmentCount);
}

function assertGreenhouseConsentRecord(record: StoredGreenhouseConsent): void {
  assertOpaqueGreenhouseId(record.id, "consent");
  if (!/^manifest_[0-9a-f-]{36}$/u.test(record.manifestId) || !Number.isFinite(Date.parse(record.expiresAt))) {
    invalidGreenhouseRecord();
  }
  assertSha256Reference(record.approvalReference);
}

function assertGreenhouseAttemptRecord(record: StoredGreenhouseAttempt): void {
  assertOpaqueGreenhouseId(record.id, "attempt");
  if (!/^consent_[0-9a-f-]{36}$/u.test(record.consentId) || !/^manifest_[0-9a-f-]{36}$/u.test(record.manifestId)) {
    invalidGreenhouseRecord();
  }
  assertSha256Reference(record.targetReference);
}

function assertGreenhouseOutcomeRecord(record: StoredGreenhouseOutcome): void {
  if (!/^outcome_[0-9a-f-]{36}$/u.test(record.id) || !/^attempt_[0-9a-f-]{36}$/u.test(record.attemptId)) {
    invalidGreenhouseRecord();
  }
  if (!new Set(["server-accepted", "server-rejected", "submitted-unknown"]).has(record.outcome)) {
    invalidGreenhouseRecord();
  }
  if (record.httpStatusClass !== undefined && !HTTP_STATUS_CLASS_PATTERN.test(record.httpStatusClass)) {
    invalidGreenhouseRecord();
  }
  if (record.receiptReference !== undefined) assertSha256Reference(record.receiptReference);
}

function asApplicationPacket(value: unknown): ApplicationPacket {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger application packet has an invalid shape.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.packetId !== "string" ||
    typeof record.profileVersionId !== "string" ||
    typeof record.jobSnapshotId !== "string" ||
    typeof record.status !== "string" ||
    record.job === null || typeof record.job !== "object" ||
    record.match === null || typeof record.match !== "object" ||
    record.safety === null || typeof record.safety !== "object" ||
    (record.safety as Record<string, unknown>).submitted !== false
  ) {
    throw new CareerOpsError("LEDGER_CORRUPT", "Ledger application packet is missing required fields.");
  }
  return value as ApplicationPacket;
}

/**
 * Append-oriented SQLite ledger. Profile and job snapshot rows are immutable at
 * both the API level and with SQLite triggers.
 */
export class Ledger {
  public readonly db: DatabaseSync;

  public constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    // Future one-shot dispatch reservations must survive a power loss before any network I/O.
    this.db.exec("PRAGMA synchronous = FULL;");
    this.initialize();
  }

  public close(): void {
    this.db.close();
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS profile_versions (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        source_path TEXT NOT NULL,
        profile_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS evidence_cards (
        id TEXT PRIMARY KEY,
        profile_version_id TEXT NOT NULL REFERENCES profile_versions(id) ON DELETE RESTRICT,
        claim TEXT NOT NULL,
        source TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS profile_preferences (
        profile_version_id TEXT PRIMARY KEY REFERENCES profile_versions(id) ON DELETE RESTRICT,
        preferences_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS profile_constraints (
        profile_version_id TEXT PRIMARY KEY REFERENCES profile_versions(id) ON DELETE RESTRICT,
        constraints_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS job_snapshots (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_url TEXT,
        source_key TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        freshness TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        normalized_json TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS job_snapshots_source_key_idx ON job_snapshots(source_key, created_at DESC);

      -- Source configuration is append-only. A disable/remove operation creates
      -- a new version rather than mutating or deleting a prior configuration.
      CREATE TABLE IF NOT EXISTS source_config_versions (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        connector_version TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('monitor', 'discover')),
        label TEXT NOT NULL,
        config_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('enabled', 'disabled', 'removed')),
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS source_config_versions_current_idx ON source_config_versions(source_id, sequence DESC);

      -- A completed refresh record is immutable. Failed/partial runs never
      -- imply a listing is closed; CareerOps does not infer closure at all.
      CREATE TABLE IF NOT EXISTS refresh_runs (
        id TEXT PRIMARY KEY,
        source_id TEXT,
        source_config_version_id TEXT REFERENCES source_config_versions(id) ON DELETE RESTRICT,
        connector_id TEXT NOT NULL,
        connector_version TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('monitor', 'discover')),
        status TEXT NOT NULL CHECK(status IN ('success', 'failed')),
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        listings_observed INTEGER NOT NULL CHECK(listings_observed >= 0),
        snapshots_created INTEGER NOT NULL CHECK(snapshots_created >= 0),
        unchanged_listings INTEGER NOT NULL CHECK(unchanged_listings >= 0),
        request_count INTEGER NOT NULL CHECK(request_count >= 0),
        complete_inventory INTEGER NOT NULL CHECK(complete_inventory IN (0, 1)),
        error_code TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS refresh_runs_source_idx ON refresh_runs(source_id, completed_at DESC);

      CREATE TABLE IF NOT EXISTS listing_identities (
        identity_key TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        provider_scope TEXT NOT NULL,
        external_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS listing_observations (
        id TEXT PRIMARY KEY,
        refresh_run_id TEXT NOT NULL REFERENCES refresh_runs(id) ON DELETE RESTRICT,
        identity_key TEXT NOT NULL REFERENCES listing_identities(identity_key) ON DELETE RESTRICT,
        job_snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id) ON DELETE RESTRICT,
        content_hash TEXT NOT NULL,
        parser_version TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        change_kind TEXT NOT NULL CHECK(change_kind IN ('new', 'changed', 'unchanged')),
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS listing_observations_identity_idx ON listing_observations(identity_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS listing_seen_events (
        id TEXT PRIMARY KEY,
        refresh_run_id TEXT NOT NULL REFERENCES refresh_runs(id) ON DELETE RESTRICT,
        listing_observation_id TEXT NOT NULL REFERENCES listing_observations(id) ON DELETE RESTRICT,
        identity_key TEXT NOT NULL REFERENCES listing_identities(identity_key) ON DELETE RESTRICT,
        event_kind TEXT NOT NULL CHECK(event_kind IN ('new', 'changed', 'unchanged')),
        seen_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS listing_seen_events_identity_idx ON listing_seen_events(identity_key, seen_at DESC);

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        profile_version_id TEXT NOT NULL REFERENCES profile_versions(id) ON DELETE RESTRICT,
        job_snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id) ON DELETE RESTRICT,
        score INTEGER NOT NULL CHECK(score >= 0 AND score <= 100),
        confidence TEXT NOT NULL,
        eligible INTEGER NOT NULL CHECK(eligible IN (0, 1)),
        explanation_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS application_packets (
        id TEXT PRIMARY KEY,
        profile_version_id TEXT NOT NULL REFERENCES profile_versions(id) ON DELETE RESTRICT,
        job_snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id) ON DELETE RESTRICT,
        input_reference TEXT NOT NULL,
        markdown_path TEXT NOT NULL,
        json_path TEXT NOT NULL,
        archive_path TEXT NOT NULL,
        status TEXT NOT NULL,
        packet_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS greenhouse_form_snapshots (
        id TEXT PRIMARY KEY,
        packet_id TEXT NOT NULL REFERENCES application_packets(id) ON DELETE RESTRICT,
        job_snapshot_id TEXT NOT NULL REFERENCES job_snapshots(id) ON DELETE RESTRICT,
        board_token TEXT NOT NULL,
        job_post_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        packet_hash TEXT NOT NULL,
        job_content_hash TEXT NOT NULL,
        job_detail_hash TEXT NOT NULL,
        schema_hash TEXT NOT NULL,
        policy_version INTEGER NOT NULL,
        safety_status TEXT NOT NULL CHECK(safety_status IN ('preparable', 'manual-required')),
        categories_json TEXT NOT NULL,
        field_count INTEGER NOT NULL CHECK(field_count >= 0),
        required_field_count INTEGER NOT NULL CHECK(required_field_count >= 0),
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS greenhouse_manifests (
        id TEXT PRIMARY KEY,
        form_snapshot_id TEXT NOT NULL REFERENCES greenhouse_form_snapshots(id) ON DELETE RESTRICT,
        packet_id TEXT NOT NULL REFERENCES application_packets(id) ON DELETE RESTRICT,
        profile_version_id TEXT NOT NULL REFERENCES profile_versions(id) ON DELETE RESTRICT,
        profile_reference TEXT NOT NULL,
        data_reference TEXT NOT NULL,
        request_reference TEXT NOT NULL,
        field_count INTEGER NOT NULL CHECK(field_count >= 0),
        attachment_count INTEGER NOT NULL CHECK(attachment_count >= 0),
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS greenhouse_consents (
        id TEXT PRIMARY KEY,
        manifest_id TEXT NOT NULL REFERENCES greenhouse_manifests(id) ON DELETE RESTRICT,
        expires_at TEXT NOT NULL,
        approval_reference TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS greenhouse_attempts (
        id TEXT PRIMARY KEY,
        consent_id TEXT NOT NULL UNIQUE REFERENCES greenhouse_consents(id) ON DELETE RESTRICT,
        manifest_id TEXT NOT NULL REFERENCES greenhouse_manifests(id) ON DELETE RESTRICT,
        target_reference TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS greenhouse_outcomes (
        id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE REFERENCES greenhouse_attempts(id) ON DELETE RESTRICT,
        outcome TEXT NOT NULL CHECK(outcome IN ('server-accepted', 'server-rejected', 'submitted-unknown')),
        http_status_class TEXT,
        receipt_reference TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        details_json TEXT NOT NULL
      ) STRICT;

      CREATE TRIGGER IF NOT EXISTS profile_versions_no_update
      BEFORE UPDATE ON profile_versions BEGIN
        SELECT RAISE(ABORT, 'profile versions are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS profile_versions_no_delete
      BEFORE DELETE ON profile_versions BEGIN
        SELECT RAISE(ABORT, 'profile versions are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS evidence_cards_no_update
      BEFORE UPDATE ON evidence_cards BEGIN
        SELECT RAISE(ABORT, 'evidence cards are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS evidence_cards_no_delete
      BEFORE DELETE ON evidence_cards BEGIN
        SELECT RAISE(ABORT, 'evidence cards are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS profile_preferences_no_update
      BEFORE UPDATE ON profile_preferences BEGIN
        SELECT RAISE(ABORT, 'profile preferences are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS profile_preferences_no_delete
      BEFORE DELETE ON profile_preferences BEGIN
        SELECT RAISE(ABORT, 'profile preferences are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS profile_constraints_no_update
      BEFORE UPDATE ON profile_constraints BEGIN
        SELECT RAISE(ABORT, 'profile constraints are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS profile_constraints_no_delete
      BEFORE DELETE ON profile_constraints BEGIN
        SELECT RAISE(ABORT, 'profile constraints are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS job_snapshots_no_update
      BEFORE UPDATE ON job_snapshots BEGIN
        SELECT RAISE(ABORT, 'job snapshots are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS job_snapshots_no_delete
      BEFORE DELETE ON job_snapshots BEGIN
        SELECT RAISE(ABORT, 'job snapshots are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS source_config_versions_no_update
      BEFORE UPDATE ON source_config_versions BEGIN
        SELECT RAISE(ABORT, 'source configuration versions are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS source_config_versions_no_delete
      BEFORE DELETE ON source_config_versions BEGIN
        SELECT RAISE(ABORT, 'source configuration versions are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS refresh_runs_no_update
      BEFORE UPDATE ON refresh_runs BEGIN
        SELECT RAISE(ABORT, 'refresh runs are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS refresh_runs_no_delete
      BEFORE DELETE ON refresh_runs BEGIN
        SELECT RAISE(ABORT, 'refresh runs are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_identities_no_update
      BEFORE UPDATE ON listing_identities BEGIN
        SELECT RAISE(ABORT, 'listing identities are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_identities_no_delete
      BEFORE DELETE ON listing_identities BEGIN
        SELECT RAISE(ABORT, 'listing identities are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_observations_no_update
      BEFORE UPDATE ON listing_observations BEGIN
        SELECT RAISE(ABORT, 'listing observations are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_observations_no_delete
      BEFORE DELETE ON listing_observations BEGIN
        SELECT RAISE(ABORT, 'listing observations are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_seen_events_no_update
      BEFORE UPDATE ON listing_seen_events BEGIN
        SELECT RAISE(ABORT, 'listing seen events are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS listing_seen_events_no_delete
      BEFORE DELETE ON listing_seen_events BEGIN
        SELECT RAISE(ABORT, 'listing seen events are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS matches_no_update
      BEFORE UPDATE ON matches BEGIN
        SELECT RAISE(ABORT, 'matches are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS matches_no_delete
      BEFORE DELETE ON matches BEGIN
        SELECT RAISE(ABORT, 'matches are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS application_packets_no_update
      BEFORE UPDATE ON application_packets BEGIN
        SELECT RAISE(ABORT, 'application packets are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS application_packets_no_delete
      BEFORE DELETE ON application_packets BEGIN
        SELECT RAISE(ABORT, 'application packets are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_form_snapshots_no_update
      BEFORE UPDATE ON greenhouse_form_snapshots BEGIN
        SELECT RAISE(ABORT, 'greenhouse form snapshots are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_form_snapshots_no_delete
      BEFORE DELETE ON greenhouse_form_snapshots BEGIN
        SELECT RAISE(ABORT, 'greenhouse form snapshots are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_manifests_no_update
      BEFORE UPDATE ON greenhouse_manifests BEGIN
        SELECT RAISE(ABORT, 'greenhouse manifests are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_manifests_no_delete
      BEFORE DELETE ON greenhouse_manifests BEGIN
        SELECT RAISE(ABORT, 'greenhouse manifests are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_consents_no_update
      BEFORE UPDATE ON greenhouse_consents BEGIN
        SELECT RAISE(ABORT, 'greenhouse consents are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_consents_no_delete
      BEFORE DELETE ON greenhouse_consents BEGIN
        SELECT RAISE(ABORT, 'greenhouse consents are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_attempts_no_update
      BEFORE UPDATE ON greenhouse_attempts BEGIN
        SELECT RAISE(ABORT, 'greenhouse attempts are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_attempts_no_delete
      BEFORE DELETE ON greenhouse_attempts BEGIN
        SELECT RAISE(ABORT, 'greenhouse attempts are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_outcomes_no_update
      BEFORE UPDATE ON greenhouse_outcomes BEGIN
        SELECT RAISE(ABORT, 'greenhouse outcomes are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS greenhouse_outcomes_no_delete
      BEFORE DELETE ON greenhouse_outcomes BEGIN
        SELECT RAISE(ABORT, 'greenhouse outcomes are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS audit_events_no_update
      BEFORE UPDATE ON audit_events BEGIN
        SELECT RAISE(ABORT, 'audit events are immutable');
      END;
      CREATE TRIGGER IF NOT EXISTS audit_events_no_delete
      BEFORE DELETE ON audit_events BEGIN
        SELECT RAISE(ABORT, 'audit events are immutable');
      END;
    `);
  }

  private writeAudit(eventType: string, details: Record<string, unknown>, createdAt = nowIso()): AuditEvent {
    const event: AuditEvent = {
      id: newId("audit"),
      eventType,
      createdAt,
      details: redactSensitiveDetails(details) as Record<string, unknown>,
    };
    this.db
      .prepare("INSERT INTO audit_events (id, event_type, created_at, details_json) VALUES (?, ?, ?, ?)")
      .run(event.id, event.eventType, event.createdAt, JSON.stringify(event.details));
    return event;
  }

  public recordAudit(eventType: string, details: Record<string, unknown>): AuditEvent {
    return this.writeAudit(eventType, details);
  }

  /** Read local audit history for review without exposing it to a remote service. */
  public getAuditEvents(limit = 100): AuditEvent[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1_000, Math.floor(limit))) : 100;
    const rows = this.db
      .prepare("SELECT id, event_type, created_at, details_json FROM audit_events ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(safeLimit);
    return rows.map((row) => {
      const record = asRow(row, "audit event");
      const details = asRow(parseJson(requiredString(record, "details_json", "audit event"), "audit event details"), "audit event details");
      return {
        id: requiredString(record, "id", "audit event"),
        eventType: requiredString(record, "event_type", "audit event"),
        createdAt: requiredString(record, "created_at", "audit event"),
        details,
      };
    });
  }

  private configuredSourceFromRow(row: unknown): ConfiguredSource {
    const record = asRow(row, "source configuration");
    const connectorIdText = requiredString(record, "connector_id", "source configuration");
    let connectorId: ConnectorId;
    let config: PersistedConnectorConfig;
    try {
      connectorId = getConnector(connectorIdText).manifest.id;
      config = validateConnectorConfig(connectorId, parseJson(requiredString(record, "config_json", "source configuration"), "source configuration"));
    } catch {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger source configuration no longer matches a reviewed connector schema.");
    }
    const mode = requiredString(record, "mode", "source configuration");
    const state = requiredString(record, "state", "source configuration");
    if ((mode !== "monitor" && mode !== "discover") || (state !== "enabled" && state !== "disabled" && state !== "removed")) {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger source configuration has an invalid state.");
    }
    try {
      assertConnectorMode(connectorId, mode);
    } catch {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger source configuration selects an unsupported connector mode.");
    }
    return {
      sourceId: requiredString(record, "source_id", "source configuration"),
      versionId: requiredString(record, "id", "source configuration"),
      connectorId,
      connectorVersion: requiredString(record, "connector_version", "source configuration"),
      mode,
      label: requiredString(record, "label", "source configuration"),
      config,
      state,
      createdAt: requiredString(record, "created_at", "source configuration"),
    };
  }

  private sourceLabel(config: PersistedConnectorConfig, supplied: string | undefined): string {
    if (supplied !== undefined) {
      const label = cleanPlainText(supplied);
      if (label.length === 0 || label.length > 120) {
        throw new CareerOpsError("SOURCE_CONFIG_INVALID", "A source label must be 1–120 plain-text characters.");
      }
      return label;
    }
    switch (config.kind) {
      case "greenhouse":
        return config.companyLabel ?? `Greenhouse board ${config.boardToken}`;
      case "lever":
        return config.companyLabel ?? `Lever site ${config.site}`;
      case "usajobs":
        return "USAJOBS profile discovery";
    }
  }

  private insertSourceConfigVersion(
    sourceId: string,
    connectorId: ConnectorId,
    mode: ConnectorMode,
    label: string,
    config: PersistedConnectorConfig,
    state: SourceState,
    createdAt: string,
  ): ConfiguredSource {
    assertConnectorMode(connectorId, mode);
    const connector = getConnector(connectorId);
    const version: ConfiguredSource = {
      sourceId,
      versionId: newId("sourcecfg"),
      connectorId,
      connectorVersion: connector.manifest.version,
      mode,
      label,
      config,
      state,
      createdAt,
    };
    this.db
      .prepare(
        `INSERT INTO source_config_versions
          (id, source_id, connector_id, connector_version, mode, label, config_json, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        version.versionId,
        version.sourceId,
        version.connectorId,
        version.connectorVersion,
        version.mode,
        version.label,
        JSON.stringify(version.config),
        version.state,
        version.createdAt,
      );
    return version;
  }

  /** Add a reviewed built-in source without making any network request. */
  public addSource(input: { connectorId: ConnectorId; mode: ConnectorMode; label?: string; config: unknown }): ConfiguredSource {
    const connector = getConnector(input.connectorId);
    assertConnectorMode(connector.manifest.id, input.mode);
    const config = validateConnectorConfig(connector.manifest.id, input.config);
    const createdAt = nowIso();
    const sourceId = newId("source");
    const label = this.sourceLabel(config, input.label);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const targetKey = sourceConfigurationKey(config);
      const duplicate = this.listSources(false).find((source) => sourceConfigurationKey(source.config) === targetKey);
      if (duplicate !== undefined) {
        throw new CareerOpsError(
          "SOURCE_CONFIG_INVALID",
          "A non-removed source already monitors that same reviewed provider target. Remove it before adding a replacement configuration.",
          { connectorId: connector.manifest.id, existingSourceId: duplicate.sourceId },
        );
      }
      const version = this.insertSourceConfigVersion(sourceId, connector.manifest.id, input.mode, label, config, "enabled", createdAt);
      this.writeAudit("source.config_added", {
        sourceId: version.sourceId,
        sourceConfigVersionId: version.versionId,
        connectorId: version.connectorId,
        connectorVersion: version.connectorVersion,
        mode: version.mode,
        label: version.label,
        config: sourceConfigSummary(version.config),
      }, createdAt);
      this.db.exec("COMMIT;");
      return version;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  /** Backward-friendly name for programmatic source configuration. */
  public createSourceConfig(input: { connectorId: ConnectorId; mode: ConnectorMode; label?: string; config: unknown }): ConfiguredSource {
    return this.addSource(input);
  }

  /** Current source state is the newest immutable version for each source ID. */
  public listSources(includeRemoved = true): ConfiguredSource[] {
    const rows = this.db
      .prepare(
        `SELECT id, source_id, connector_id, connector_version, mode, label, config_json, state, created_at
         FROM source_config_versions ORDER BY sequence DESC`,
      )
      .all();
    const current = new Map<string, ConfiguredSource>();
    for (const row of rows) {
      const source = this.configuredSourceFromRow(row);
      if (!current.has(source.sourceId)) current.set(source.sourceId, source);
    }
    return [...current.values()]
      .filter((source) => includeRemoved || source.state !== "removed")
      .sort((left, right) => left.label.localeCompare(right.label) || left.sourceId.localeCompare(right.sourceId));
  }

  public getSource(sourceId: string): ConfiguredSource | undefined {
    return this.listSources(true).find((source) => source.sourceId === sourceId);
  }

  public getSourceConfigVersion(versionId: string): ConfiguredSource | undefined {
    const row = this.db.prepare(
      `SELECT id, source_id, connector_id, connector_version, mode, label, config_json, state, created_at
       FROM source_config_versions WHERE id = ?`,
    ).get(versionId);
    return isAbsentOptionalRow(row) ? undefined : this.configuredSourceFromRow(row);
  }

  private changeSourceState(sourceId: string, state: SourceState): ConfiguredSource {
    const current = this.getSource(sourceId);
    if (current === undefined) {
      throw new CareerOpsError("SOURCE_CONFIG_NOT_FOUND", "No local configured source has that source ID.");
    }
    if (current.state === "removed") {
      throw new CareerOpsError("SOURCE_CONFIG_NOT_FOUND", "That source was removed locally; add it again instead of reactivating historical configuration.");
    }
    if (current.state === state) return current;
    const createdAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const version = this.insertSourceConfigVersion(
        current.sourceId,
        current.connectorId,
        current.mode,
        current.label,
        current.config,
        state,
        createdAt,
      );
      this.writeAudit(state === "removed" ? "source.config_removed" : "source.config_state_changed", {
        sourceId: version.sourceId,
        sourceConfigVersionId: version.versionId,
        connectorId: version.connectorId,
        state: version.state,
      }, createdAt);
      this.db.exec("COMMIT;");
      return version;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public disableSource(sourceId: string): ConfiguredSource {
    return this.changeSourceState(sourceId, "disabled");
  }

  public enableSource(sourceId: string): ConfiguredSource {
    return this.changeSourceState(sourceId, "enabled");
  }

  /** Remove means deactivate via immutable state history, never erase provenance. */
  public removeSource(sourceId: string): ConfiguredSource {
    return this.changeSourceState(sourceId, "removed");
  }

  public createRefreshRun(input: Omit<SourceRefreshRun, "id"> & { id?: string }): SourceRefreshRun {
    const nonNegative = [input.listingsObserved, input.snapshotsCreated, input.unchangedListings, input.requestCount];
    if (nonNegative.some((value) => !Number.isInteger(value) || value < 0)) {
      throw new CareerOpsError("LEDGER_CORRUPT", "A source refresh run has invalid local count metadata.");
    }
    if (input.status !== "success" && input.status !== "failed") {
      throw new CareerOpsError("LEDGER_CORRUPT", "A source refresh run has an invalid local status.");
    }
    const connector = getConnector(input.connectorId);
    assertConnectorMode(connector.manifest.id, input.mode);
    if (input.sourceConfigVersionId !== undefined) {
      const source = this.getSourceConfigVersion(input.sourceConfigVersionId);
      if (source === undefined || source.sourceId !== input.sourceId || source.connectorId !== input.connectorId) {
        throw new CareerOpsError("LEDGER_CORRUPT", "A source refresh run is not bound to its local source configuration version.");
      }
    }
    const requestedId = input.id;
    if (requestedId !== undefined && !/^refresh_[0-9a-f-]{36}$/u.test(requestedId)) {
      throw new CareerOpsError("LEDGER_CORRUPT", "A source refresh run has an invalid local ID.");
    }
    const run: SourceRefreshRun = { ...input, id: requestedId ?? newId("refresh") };
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO refresh_runs
            (id, source_id, source_config_version_id, connector_id, connector_version, mode, status, started_at, completed_at, listings_observed, snapshots_created, unchanged_listings, request_count, complete_inventory, error_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.sourceId ?? null,
          run.sourceConfigVersionId ?? null,
          run.connectorId,
          run.connectorVersion,
          run.mode,
          run.status,
          run.startedAt,
          run.completedAt,
          run.listingsObserved,
          run.snapshotsCreated,
          run.unchangedListings,
          run.requestCount,
          run.completeInventory ? 1 : 0,
          run.errorCode ?? null,
        );
      this.writeAudit("source.refresh_completed", {
        refreshRunId: run.id,
        ...(run.sourceId === undefined ? {} : { sourceId: run.sourceId }),
        ...(run.sourceConfigVersionId === undefined ? {} : { sourceConfigVersionId: run.sourceConfigVersionId }),
        connectorId: run.connectorId,
        connectorVersion: run.connectorVersion,
        mode: run.mode,
        status: run.status,
        listingsObserved: run.listingsObserved,
        snapshotsCreated: run.snapshotsCreated,
        unchangedListings: run.unchangedListings,
        requestCount: run.requestCount,
        completeInventory: run.completeInventory,
        ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
      }, run.completedAt);
      this.db.exec("COMMIT;");
      return run;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getRefreshRuns(sourceId?: string, limit = 100): SourceRefreshRun[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1_000, Math.floor(limit))) : 100;
    const rows = sourceId === undefined
      ? this.db.prepare(
          `SELECT id, source_id, source_config_version_id, connector_id, connector_version, mode, status, started_at, completed_at, listings_observed, snapshots_created, unchanged_listings, request_count, complete_inventory, error_code
           FROM refresh_runs ORDER BY completed_at DESC, id DESC LIMIT ?`,
        ).all(safeLimit)
      : this.db.prepare(
          `SELECT id, source_id, source_config_version_id, connector_id, connector_version, mode, status, started_at, completed_at, listings_observed, snapshots_created, unchanged_listings, request_count, complete_inventory, error_code
           FROM refresh_runs WHERE source_id = ? ORDER BY completed_at DESC, id DESC LIMIT ?`,
        ).all(sourceId, safeLimit);
    return rows.map((row) => {
      const record = asRow(row, "refresh run");
      const connectorIdText = requiredString(record, "connector_id", "refresh run");
      let connectorId: ConnectorId;
      try {
        connectorId = getConnector(connectorIdText).manifest.id;
      } catch {
        throw new CareerOpsError("LEDGER_CORRUPT", "Ledger refresh run references an unknown connector.");
      }
      const mode = requiredString(record, "mode", "refresh run");
      const status = requiredString(record, "status", "refresh run");
      if ((mode !== "monitor" && mode !== "discover") || (status !== "success" && status !== "failed")) {
        throw new CareerOpsError("LEDGER_CORRUPT", "Ledger refresh run has an invalid state.");
      }
      const optionalString = (key: string): string | undefined => typeof record[key] === "string" ? record[key] as string : undefined;
      const sourceIdValue = optionalString("source_id");
      const sourceConfigVersionId = optionalString("source_config_version_id");
      const errorCode = optionalString("error_code");
      const run: SourceRefreshRun = {
        id: requiredString(record, "id", "refresh run"),
        connectorId,
        connectorVersion: requiredString(record, "connector_version", "refresh run"),
        mode,
        status,
        startedAt: requiredString(record, "started_at", "refresh run"),
        completedAt: requiredString(record, "completed_at", "refresh run"),
        listingsObserved: requiredNumber(record, "listings_observed", "refresh run"),
        snapshotsCreated: requiredNumber(record, "snapshots_created", "refresh run"),
        unchangedListings: requiredNumber(record, "unchanged_listings", "refresh run"),
        requestCount: requiredNumber(record, "request_count", "refresh run"),
        completeInventory: requiredNumber(record, "complete_inventory", "refresh run") === 1,
      };
      if (sourceIdValue !== undefined) run.sourceId = sourceIdValue;
      if (sourceConfigVersionId !== undefined) run.sourceConfigVersionId = sourceConfigVersionId;
      if (errorCode !== undefined) run.errorCode = errorCode;
      return run;
    });
  }

  /** Append an observation/seen event while retaining strict provider identity. */
  public recordListingObservations(refreshRunId: string, entries: readonly ListingObservationInput[]): ListingObservation[] {
    const createdAt = nowIso();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const identityInsert = this.db.prepare(
        `INSERT INTO listing_identities (identity_key, connector_id, provider_scope, external_id, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(identity_key) DO NOTHING`,
      );
      const identityRead = this.db.prepare(
        "SELECT connector_id, provider_scope, external_id FROM listing_identities WHERE identity_key = ?",
      );
      const observationInsert = this.db.prepare(
        `INSERT INTO listing_observations
          (id, refresh_run_id, identity_key, job_snapshot_id, content_hash, parser_version, observed_at, change_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const seenInsert = this.db.prepare(
        `INSERT INTO listing_seen_events (id, refresh_run_id, listing_observation_id, identity_key, event_kind, seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const observations: ListingObservation[] = [];
      for (const entry of entries) {
        if (
          entry.identityKey.length === 0 || entry.identityKey.length > 400 || entry.providerScope.length === 0 || entry.providerScope.length > 200 ||
          entry.externalId.length === 0 || entry.externalId.length > 200 || entry.jobSnapshotId.length === 0 ||
          !/^[0-9a-f]{64}$/u.test(entry.contentHash) || entry.parserVersion.length === 0 || entry.parserVersion.length > 100 ||
          (entry.changeKind !== "new" && entry.changeKind !== "changed" && entry.changeKind !== "unchanged")
        ) {
          throw new CareerOpsError("LEDGER_CORRUPT", "A listing observation has invalid local provenance fields.");
        }
        identityInsert.run(entry.identityKey, entry.connectorId, entry.providerScope, entry.externalId, createdAt);
        const identity = asRow(identityRead.get(entry.identityKey), "listing identity");
        if (
          requiredString(identity, "connector_id", "listing identity") !== entry.connectorId ||
          requiredString(identity, "provider_scope", "listing identity") !== entry.providerScope ||
          requiredString(identity, "external_id", "listing identity") !== entry.externalId
        ) {
          throw new CareerOpsError("LEDGER_CORRUPT", "A listing identity conflicts with prior immutable provenance.");
        }
        const observation: ListingObservation = { id: newId("observation"), refreshRunId, ...entry };
        observationInsert.run(
          observation.id,
          observation.refreshRunId,
          observation.identityKey,
          observation.jobSnapshotId,
          observation.contentHash,
          observation.parserVersion,
          observation.observedAt,
          observation.changeKind,
          createdAt,
        );
        seenInsert.run(newId("seen"), observation.refreshRunId, observation.id, observation.identityKey, observation.changeKind, observation.observedAt);
        observations.push(observation);
      }
      this.db.exec("COMMIT;");
      return observations;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getListingObservations(identityKey: string, limit = 100): ListingObservation[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1_000, Math.floor(limit))) : 100;
    const rows = this.db.prepare(
      `SELECT observations.id, observations.refresh_run_id, observations.identity_key, observations.job_snapshot_id,
              observations.content_hash, observations.parser_version, observations.observed_at, observations.change_kind,
              identities.connector_id, identities.provider_scope, identities.external_id
       FROM listing_observations AS observations
       JOIN listing_identities AS identities ON identities.identity_key = observations.identity_key
       WHERE observations.identity_key = ? ORDER BY observations.created_at DESC, observations.id DESC LIMIT ?`,
    ).all(identityKey, safeLimit);
    return rows.map((row) => {
      const record = asRow(row, "listing observation");
      const changeKind = requiredString(record, "change_kind", "listing observation");
      if (changeKind !== "new" && changeKind !== "changed" && changeKind !== "unchanged") {
        throw new CareerOpsError("LEDGER_CORRUPT", "Ledger listing observation has an invalid change kind.");
      }
      let connectorId: ConnectorId;
      try {
        connectorId = getConnector(requiredString(record, "connector_id", "listing identity")).manifest.id;
      } catch {
        throw new CareerOpsError("LEDGER_CORRUPT", "Ledger listing observation references an unknown connector.");
      }
      return {
        id: requiredString(record, "id", "listing observation"),
        refreshRunId: requiredString(record, "refresh_run_id", "listing observation"),
        identityKey: requiredString(record, "identity_key", "listing observation"),
        connectorId,
        providerScope: requiredString(record, "provider_scope", "listing identity"),
        externalId: requiredString(record, "external_id", "listing identity"),
        jobSnapshotId: requiredString(record, "job_snapshot_id", "listing observation"),
        contentHash: requiredString(record, "content_hash", "listing observation"),
        parserVersion: requiredString(record, "parser_version", "listing observation"),
        observedAt: requiredString(record, "observed_at", "listing observation"),
        changeKind,
      };
    });
  }

  public createProfileVersion(profile: ProfileInput, sourcePath: string): ProfileVersion {
    const createdAt = nowIso();
    const version: ProfileVersion = {
      id: newId("profile"),
      fingerprint: hashJson(profile),
      createdAt,
      sourcePath,
      profile,
    };

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          "INSERT INTO profile_versions (id, fingerprint, created_at, source_path, profile_json) VALUES (?, ?, ?, ?, ?)",
        )
        .run(version.id, version.fingerprint, version.createdAt, version.sourcePath, JSON.stringify(version.profile));
      this.db
        .prepare("INSERT INTO profile_preferences (profile_version_id, preferences_json, created_at) VALUES (?, ?, ?)")
        .run(version.id, JSON.stringify(profile.preferences), createdAt);
      this.db
        .prepare("INSERT INTO profile_constraints (profile_version_id, constraints_json, created_at) VALUES (?, ?, ?)")
        .run(version.id, JSON.stringify(profile.constraints), createdAt);
      for (const [index, evidence] of profile.evidence.entries()) {
        this.db
          .prepare(
            "INSERT INTO evidence_cards (id, profile_version_id, claim, source, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            `${version.id}:evidence:${index + 1}`,
            version.id,
            evidence.claim,
            evidence.source,
            JSON.stringify(evidence.tags),
            createdAt,
          );
      }
      this.db
        .prepare("INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run("active_profile_version_id", version.id);
      this.writeAudit("profile.imported", {
        profileVersionId: version.id,
        fingerprint: version.fingerprint,
        evidenceCount: profile.evidence.length,
      }, createdAt);
      this.db.exec("COMMIT;");
      return version;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getActiveProfile(): ProfileVersion {
    const activeRow = this.db.prepare("SELECT value FROM metadata WHERE key = ?").get("active_profile_version_id");
    if (isAbsentOptionalRow(activeRow)) {
      throw new CareerOpsError(
        "PROFILE_REQUIRED",
        "No profile is available in this workspace. Run careerops setup with --profile first.",
      );
    }
    const profileId = requiredString(asRow(activeRow, "metadata"), "value", "metadata");
    return this.getProfileVersion(profileId);
  }

  /** Read an immutable profile version selected by an application packet. */
  public getProfileVersion(profileId: string): ProfileVersion {
    const row = this.db
      .prepare("SELECT id, fingerprint, created_at, source_path, profile_json FROM profile_versions WHERE id = ?")
      .get(profileId);
    if (isAbsentOptionalRow(row)) {
      throw new CareerOpsError("LEDGER_CORRUPT", "An application packet references a missing profile version.");
    }
    const record = asRow(row, "profile version");
    const profileJson = requiredString(record, "profile_json", "profile version");
    let profile: ProfileInput;
    try {
      profile = validateProfile(parseJson(profileJson, "profile version"));
    } catch (cause) {
      if (cause instanceof CareerOpsError) {
        throw new CareerOpsError("LEDGER_CORRUPT", "The selected profile version no longer matches the profile schema.");
      }
      throw cause;
    }
    return {
      id: requiredString(record, "id", "profile version"),
      fingerprint: requiredString(record, "fingerprint", "profile version"),
      createdAt: requiredString(record, "created_at", "profile version"),
      sourcePath: requiredString(record, "source_path", "profile version"),
      profile,
    };
  }

  public getEvidenceCards(profileVersionId: string): StoredEvidenceCard[] {
    const rows = this.db
      .prepare(
        "SELECT id, profile_version_id, claim, source, tags_json, created_at FROM evidence_cards WHERE profile_version_id = ? ORDER BY created_at, id",
      )
      .all(profileVersionId);
    return rows.map((row) => {
      const record = asRow(row, "evidence card");
      const tagsValue = parseJson(requiredString(record, "tags_json", "evidence card"), "evidence card tags");
      if (!Array.isArray(tagsValue) || tagsValue.some((tag) => typeof tag !== "string")) {
        throw new CareerOpsError("LEDGER_CORRUPT", "Ledger evidence card tags are invalid.");
      }
      return {
        id: requiredString(record, "id", "evidence card"),
        profileVersionId: requiredString(record, "profile_version_id", "evidence card"),
        claim: requiredString(record, "claim", "evidence card"),
        source: requiredString(record, "source", "evidence card"),
        tags: tagsValue,
        createdAt: requiredString(record, "created_at", "evidence card"),
      };
    });
  }

  public createJobSnapshots(records: Array<{ job: NormalizedJob; raw: unknown }>): JobSnapshot[] {
    const createdAt = nowIso();
    const snapshots: JobSnapshot[] = records.map(({ job, raw }) => ({
      id: newId("job"),
      createdAt,
      job,
      raw,
    }));

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const statement = this.db.prepare(
        `INSERT INTO job_snapshots
          (id, source_type, source_url, source_key, fetched_at, freshness, content_hash, normalized_json, raw_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const snapshot of snapshots) {
        statement.run(
          snapshot.id,
          snapshot.job.source.type,
          snapshot.job.source.sourceUrl ?? null,
          snapshot.job.source.sourceKey,
          snapshot.job.source.fetchedAt,
          snapshot.job.source.freshness,
          snapshot.job.source.contentHash,
          JSON.stringify(snapshot.job),
          JSON.stringify(snapshot.raw),
          snapshot.createdAt,
        );
      }
      this.db.exec("COMMIT;");
      return snapshots;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public createMatches(profileVersionId: string, matches: Array<{ jobSnapshotId: string; match: MatchResult }>): StoredMatch[] {
    const createdAt = nowIso();
    const stored = matches.map(({ jobSnapshotId, match }) => ({
      id: newId("match"),
      profileVersionId,
      jobSnapshotId,
      createdAt,
      ...match,
    }));
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const statement = this.db.prepare(
        `INSERT INTO matches
          (id, profile_version_id, job_snapshot_id, score, confidence, eligible, explanation_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const match of stored) {
        statement.run(
          match.id,
          match.profileVersionId,
          match.jobSnapshotId,
          match.score,
          match.confidence,
          match.eligible ? 1 : 0,
          JSON.stringify({
            score: match.score,
            confidence: match.confidence,
            eligible: match.eligible,
            explanation: match.explanation,
          }),
          match.createdAt,
        );
      }
      this.db.exec("COMMIT;");
      return stored;
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getLatestJobSnapshots(): JobSnapshot[] {
    const rows = this.db
      .prepare("SELECT id, normalized_json, raw_json, created_at FROM job_snapshots ORDER BY created_at DESC, id DESC")
      .all();
    const latestBySource = new Map<string, JobSnapshot>();
    for (const row of rows) {
      const record = asRow(row, "job snapshot");
      const job = asNormalizedJob(parseJson(requiredString(record, "normalized_json", "job snapshot"), "job snapshot"));
      const key = job.source.sourceKey;
      if (!latestBySource.has(key)) {
        latestBySource.set(key, {
          id: requiredString(record, "id", "job snapshot"),
          createdAt: requiredString(record, "created_at", "job snapshot"),
          job,
          raw: parseJson(requiredString(record, "raw_json", "job snapshot"), "job snapshot raw data"),
        });
      }
    }
    return [...latestBySource.values()];
  }

  private jobSnapshotFromRow(row: unknown): JobSnapshot {
    const record = asRow(row, "job snapshot");
    return {
      id: requiredString(record, "id", "job snapshot"),
      createdAt: requiredString(record, "created_at", "job snapshot"),
      job: asNormalizedJob(parseJson(requiredString(record, "normalized_json", "job snapshot"), "job snapshot")),
      raw: parseJson(requiredString(record, "raw_json", "job snapshot"), "job snapshot raw data"),
    };
  }

  public getJobSnapshotById(jobSnapshotId: string): JobSnapshot | undefined {
    const row = this.db
      .prepare("SELECT id, normalized_json, raw_json, created_at FROM job_snapshots WHERE id = ?")
      .get(jobSnapshotId);
    return isAbsentOptionalRow(row) ? undefined : this.jobSnapshotFromRow(row);
  }

  /** Use the existing source-key index rather than scanning all snapshots for a Greenhouse selector. */
  public getLatestJobSnapshotBySourceKey(sourceKey: string): JobSnapshot | undefined {
    const row = this.db
      .prepare(
        "SELECT id, normalized_json, raw_json, created_at FROM job_snapshots WHERE source_key = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(sourceKey);
    return isAbsentOptionalRow(row) ? undefined : this.jobSnapshotFromRow(row);
  }

  public getMatchForSnapshot(profileVersionId: string, jobSnapshotId: string): MatchResult | undefined {
    const row = this.db
      .prepare(
        "SELECT score, confidence, eligible, explanation_json FROM matches WHERE profile_version_id = ? AND job_snapshot_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(profileVersionId, jobSnapshotId);
    if (isAbsentOptionalRow(row)) {
      return undefined;
    }
    const record = asRow(row, "match");
    const stored = asMatchResult(parseJson(requiredString(record, "explanation_json", "match"), "match explanation"));
    const rowScore = requiredNumber(record, "score", "match");
    const rowConfidence = requiredString(record, "confidence", "match");
    const rowEligible = requiredNumber(record, "eligible", "match") === 1;
    if (stored.score !== rowScore || stored.confidence !== rowConfidence || stored.eligible !== rowEligible) {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger match columns do not agree with its stored explanation.");
    }
    return stored;
  }

  public getApplicationPacket(packetId: string): ApplicationPacket | undefined {
    const row = this.db.prepare("SELECT id, packet_json FROM application_packets WHERE id = ?").get(packetId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "application packet");
    const packet = asApplicationPacket(parseJson(requiredString(record, "packet_json", "application packet"), "application packet"));
    if (packet.packetId !== requiredString(record, "id", "application packet")) {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger application packet ID does not agree with its contents.");
    }
    return packet;
  }

  public createGreenhouseFormSnapshot(record: StoredGreenhouseFormSnapshot): void {
    assertGreenhouseFormSnapshotRecord(record);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO greenhouse_form_snapshots
            (id, packet_id, job_snapshot_id, board_token, job_post_id, endpoint, packet_hash, job_content_hash, job_detail_hash, schema_hash, policy_version, safety_status, categories_json, field_count, required_field_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.packetId,
          record.jobSnapshotId,
          record.boardToken,
          record.jobPostId,
          record.endpoint,
          record.packetHash,
          record.jobContentHash,
          record.jobDetailHash,
          record.schemaHash,
          record.policyVersion,
          record.safetyStatus,
          JSON.stringify(record.categories),
          record.fieldCount,
          record.requiredFieldCount,
          record.createdAt,
        );
      this.writeAudit("greenhouse.form_inspected", {
        formSnapshotId: record.id,
        packetId: record.packetId,
        jobSnapshotId: record.jobSnapshotId,
        safetyStatus: record.safetyStatus,
        policyVersion: record.policyVersion,
        sensitivityCategoryCount: record.categories.length,
        fieldCount: record.fieldCount,
        requiredFieldCount: record.requiredFieldCount,
      }, record.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getGreenhouseFormSnapshot(formSnapshotId: string): StoredGreenhouseFormSnapshot | undefined {
    const row = this.db
      .prepare(
        `SELECT id, packet_id, job_snapshot_id, board_token, job_post_id, endpoint, packet_hash, job_content_hash, job_detail_hash, schema_hash, policy_version, safety_status, categories_json, field_count, required_field_count, created_at
         FROM greenhouse_form_snapshots WHERE id = ?`,
      )
      .get(formSnapshotId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse form snapshot");
    const safetyStatus = requiredString(record, "safety_status", "greenhouse form snapshot");
    const policyVersion = requiredNumber(record, "policy_version", "greenhouse form snapshot");
    if (safetyStatus !== "preparable" && safetyStatus !== "manual-required") {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger Greenhouse form snapshot safety status is invalid.");
    }
    if (policyVersion !== GREENHOUSE_FORM_POLICY_VERSION) {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger Greenhouse form snapshot policy version is invalid.");
    }
    return {
      id: requiredString(record, "id", "greenhouse form snapshot"),
      packetId: requiredString(record, "packet_id", "greenhouse form snapshot"),
      jobSnapshotId: requiredString(record, "job_snapshot_id", "greenhouse form snapshot"),
      boardToken: requiredString(record, "board_token", "greenhouse form snapshot"),
      jobPostId: requiredString(record, "job_post_id", "greenhouse form snapshot"),
      endpoint: requiredString(record, "endpoint", "greenhouse form snapshot"),
      packetHash: requiredString(record, "packet_hash", "greenhouse form snapshot"),
      jobContentHash: requiredString(record, "job_content_hash", "greenhouse form snapshot"),
      jobDetailHash: requiredString(record, "job_detail_hash", "greenhouse form snapshot"),
      schemaHash: requiredString(record, "schema_hash", "greenhouse form snapshot"),
      policyVersion: GREENHOUSE_FORM_POLICY_VERSION,
      safetyStatus,
      categories: asStringArray(parseJson(requiredString(record, "categories_json", "greenhouse form snapshot"), "greenhouse form categories"), "greenhouse form categories"),
      fieldCount: requiredNumber(record, "field_count", "greenhouse form snapshot"),
      requiredFieldCount: requiredNumber(record, "required_field_count", "greenhouse form snapshot"),
      createdAt: requiredString(record, "created_at", "greenhouse form snapshot"),
    };
  }

  public createGreenhouseManifest(record: StoredGreenhouseManifest): void {
    assertGreenhouseManifestRecord(record);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO greenhouse_manifests
            (id, form_snapshot_id, packet_id, profile_version_id, profile_reference, data_reference, request_reference, field_count, attachment_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.formSnapshotId,
          record.packetId,
          record.profileVersionId,
          record.profileReference,
          record.dataReference,
          record.requestReference,
          record.fieldCount,
          record.attachmentCount,
          record.createdAt,
        );
      this.writeAudit("greenhouse.manifest_prepared", {
        manifestId: record.id,
        formSnapshotId: record.formSnapshotId,
        packetId: record.packetId,
        fieldCount: record.fieldCount,
        attachmentCount: record.attachmentCount,
      }, record.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getGreenhouseManifest(manifestId: string): StoredGreenhouseManifest | undefined {
    const row = this.db
      .prepare(
        `SELECT id, form_snapshot_id, packet_id, profile_version_id, profile_reference, data_reference, request_reference, field_count, attachment_count, created_at
         FROM greenhouse_manifests WHERE id = ?`,
      )
      .get(manifestId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse manifest");
    return {
      id: requiredString(record, "id", "greenhouse manifest"),
      formSnapshotId: requiredString(record, "form_snapshot_id", "greenhouse manifest"),
      packetId: requiredString(record, "packet_id", "greenhouse manifest"),
      profileVersionId: requiredString(record, "profile_version_id", "greenhouse manifest"),
      profileReference: requiredString(record, "profile_reference", "greenhouse manifest"),
      dataReference: requiredString(record, "data_reference", "greenhouse manifest"),
      requestReference: requiredString(record, "request_reference", "greenhouse manifest"),
      fieldCount: requiredNumber(record, "field_count", "greenhouse manifest"),
      attachmentCount: requiredNumber(record, "attachment_count", "greenhouse manifest"),
      createdAt: requiredString(record, "created_at", "greenhouse manifest"),
    };
  }

  public createGreenhouseConsent(record: StoredGreenhouseConsent): void {
    assertGreenhouseConsentRecord(record);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare("INSERT INTO greenhouse_consents (id, manifest_id, expires_at, approval_reference, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(record.id, record.manifestId, record.expiresAt, record.approvalReference, record.createdAt);
      this.writeAudit("greenhouse.consent_created", {
        consentId: record.id,
        manifestId: record.manifestId,
        expiresAt: record.expiresAt,
      }, record.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getGreenhouseConsent(consentId: string): StoredGreenhouseConsent | undefined {
    const row = this.db
      .prepare("SELECT id, manifest_id, expires_at, approval_reference, created_at FROM greenhouse_consents WHERE id = ?")
      .get(consentId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse consent");
    return {
      id: requiredString(record, "id", "greenhouse consent"),
      manifestId: requiredString(record, "manifest_id", "greenhouse consent"),
      expiresAt: requiredString(record, "expires_at", "greenhouse consent"),
      approvalReference: requiredString(record, "approval_reference", "greenhouse consent"),
      createdAt: requiredString(record, "created_at", "greenhouse consent"),
    };
  }

  /** Reserve a consent/target before any future transport; caller must never retry after this point. */
  public reserveGreenhouseAttempt(record: StoredGreenhouseAttempt): void {
    assertGreenhouseAttemptRecord(record);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare("INSERT INTO greenhouse_attempts (id, consent_id, manifest_id, target_reference, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(record.id, record.consentId, record.manifestId, record.targetReference, record.createdAt);
      this.writeAudit("greenhouse.dispatch_reserved", {
        attemptId: record.id,
        consentId: record.consentId,
        manifestId: record.manifestId,
      }, record.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      const message = cause instanceof Error ? cause.message : "";
      if (/UNIQUE constraint failed: greenhouse_attempts\.(?:consent_id|target_reference)/u.test(message)) {
        throw new CareerOpsError(
          "GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED",
          "This consent or local candidate/job target already has a durable submission attempt; CareerOps will not resend it.",
        );
      }
      throw cause;
    }
  }

  public getGreenhouseAttemptByConsent(consentId: string): StoredGreenhouseAttempt | undefined {
    const row = this.db
      .prepare("SELECT id, consent_id, manifest_id, target_reference, created_at FROM greenhouse_attempts WHERE consent_id = ?")
      .get(consentId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse attempt");
    return {
      id: requiredString(record, "id", "greenhouse attempt"),
      consentId: requiredString(record, "consent_id", "greenhouse attempt"),
      manifestId: requiredString(record, "manifest_id", "greenhouse attempt"),
      targetReference: requiredString(record, "target_reference", "greenhouse attempt"),
      createdAt: requiredString(record, "created_at", "greenhouse attempt"),
    };
  }

  public getGreenhouseAttemptById(attemptId: string): StoredGreenhouseAttempt | undefined {
    const row = this.db
      .prepare("SELECT id, consent_id, manifest_id, target_reference, created_at FROM greenhouse_attempts WHERE id = ?")
      .get(attemptId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse attempt");
    return {
      id: requiredString(record, "id", "greenhouse attempt"),
      consentId: requiredString(record, "consent_id", "greenhouse attempt"),
      manifestId: requiredString(record, "manifest_id", "greenhouse attempt"),
      targetReference: requiredString(record, "target_reference", "greenhouse attempt"),
      createdAt: requiredString(record, "created_at", "greenhouse attempt"),
    };
  }

  public createGreenhouseOutcome(record: StoredGreenhouseOutcome): void {
    assertGreenhouseOutcomeRecord(record);
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          "INSERT INTO greenhouse_outcomes (id, attempt_id, outcome, http_status_class, receipt_reference, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(record.id, record.attemptId, record.outcome, record.httpStatusClass ?? null, record.receiptReference ?? null, record.createdAt);
      this.writeAudit("greenhouse.dispatch_outcome", {
        attemptId: record.attemptId,
        outcome: record.outcome,
        ...(record.httpStatusClass === undefined ? {} : { httpStatusClass: record.httpStatusClass }),
      }, record.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }

  public getGreenhouseOutcome(attemptId: string): StoredGreenhouseOutcome | undefined {
    const row = this.db
      .prepare("SELECT id, attempt_id, outcome, http_status_class, receipt_reference, created_at FROM greenhouse_outcomes WHERE attempt_id = ?")
      .get(attemptId);
    if (isAbsentOptionalRow(row)) return undefined;
    const record = asRow(row, "greenhouse outcome");
    const outcome = requiredString(record, "outcome", "greenhouse outcome");
    if (outcome !== "server-accepted" && outcome !== "server-rejected" && outcome !== "submitted-unknown") {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger Greenhouse outcome is invalid.");
    }
    const statusClass = record.http_status_class;
    const receiptReference = record.receipt_reference;
    if (statusClass !== null && statusClass !== undefined && typeof statusClass !== "string") {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger Greenhouse outcome status is invalid.");
    }
    if (receiptReference !== null && receiptReference !== undefined && typeof receiptReference !== "string") {
      throw new CareerOpsError("LEDGER_CORRUPT", "Ledger Greenhouse outcome receipt is invalid.");
    }
    return {
      id: requiredString(record, "id", "greenhouse outcome"),
      attemptId: requiredString(record, "attempt_id", "greenhouse outcome"),
      outcome,
      ...(typeof statusClass === "string" ? { httpStatusClass: statusClass } : {}),
      ...(typeof receiptReference === "string" ? { receiptReference } : {}),
      createdAt: requiredString(record, "created_at", "greenhouse outcome"),
    };
  }

  public createApplicationPacket(record: ApplicationPacketRecord): void {
    const packet = record.packet;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO application_packets
            (id, profile_version_id, job_snapshot_id, input_reference, markdown_path, json_path, archive_path, status, packet_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          packet.packetId,
          packet.profileVersionId,
          packet.jobSnapshotId,
          packet.inputReference,
          record.markdownPath,
          record.jsonPath,
          record.archivePath,
          packet.status,
          JSON.stringify(packet),
          packet.createdAt,
        );
      this.writeAudit("application.packet_created", {
        packetId: packet.packetId,
        jobSnapshotId: packet.jobSnapshotId,
        profileVersionId: packet.profileVersionId,
        draftLimited: packet.draftLimited,
        submitted: false,
      }, packet.createdAt);
      this.db.exec("COMMIT;");
    } catch (cause) {
      this.db.exec("ROLLBACK;");
      throw cause;
    }
  }
}
