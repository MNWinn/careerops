import { DatabaseSync } from "node:sqlite";

import type {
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
import { CareerOpsError } from "./errors.js";
import { newId, nowIso, hashJson } from "./utils.js";
import { validateProfile } from "./validation.js";

type SqlRow = Record<string, unknown>;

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
      details,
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
    if (activeRow === undefined) {
      throw new CareerOpsError(
        "PROFILE_REQUIRED",
        "No profile is available in this workspace. Run careerops setup with --profile first.",
      );
    }
    const profileId = requiredString(asRow(activeRow, "metadata"), "value", "metadata");
    const row = this.db
      .prepare("SELECT id, fingerprint, created_at, source_path, profile_json FROM profile_versions WHERE id = ?")
      .get(profileId);
    if (row === undefined) {
      throw new CareerOpsError("LEDGER_CORRUPT", "The active profile pointer does not reference a profile version.");
    }
    const record = asRow(row, "profile version");
    const profileJson = requiredString(record, "profile_json", "profile version");
    let profile: ProfileInput;
    try {
      profile = validateProfile(parseJson(profileJson, "profile version"));
    } catch (cause) {
      if (cause instanceof CareerOpsError) {
        throw new CareerOpsError("LEDGER_CORRUPT", "The active profile version no longer matches the profile schema.");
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

  public getMatchForSnapshot(profileVersionId: string, jobSnapshotId: string): MatchResult | undefined {
    const row = this.db
      .prepare(
        "SELECT score, confidence, eligible, explanation_json FROM matches WHERE profile_version_id = ? AND job_snapshot_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(profileVersionId, jobSnapshotId);
    if (row === undefined) {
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
