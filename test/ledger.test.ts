import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import { runApply } from "../src/apply.js";
import { CareerOpsError } from "../src/errors.js";
import { normalizeFixtureJob } from "../src/jobs.js";
import { Ledger } from "../src/ledger.js";
import { validateJobFile, validateProfile } from "../src/validation.js";
import { openWorkspace } from "../src/workspace.js";
import { fixtureJson, removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

test("opening a pre-Greenhouse ledger initializes new immutable tables without breaking packet workflow", async () => {
  const root = await temporaryWorkspace();
  const workspace = await openWorkspace(root);
  let ledger = new Ledger(workspace.databasePath);
  try {
    // Simulate a workspace created by the prior schema: its original tables and
    // history remain, while every newly introduced Greenhouse table is absent.
    const legacyProfile = validateProfile(await fixtureJson("profile.synthetic.json"));
    const legacyVersion = ledger.createProfileVersion(legacyProfile, "/external/profile.synthetic.json");
    ledger.db.exec(`
      DROP TABLE IF EXISTS greenhouse_outcomes;
      DROP TABLE IF EXISTS greenhouse_attempts;
      DROP TABLE IF EXISTS greenhouse_consents;
      DROP TABLE IF EXISTS greenhouse_manifests;
      DROP TABLE IF EXISTS greenhouse_form_snapshots;
      DROP TABLE IF EXISTS listing_seen_events;
      DROP TABLE IF EXISTS listing_observations;
      DROP TABLE IF EXISTS listing_identities;
      DROP TABLE IF EXISTS refresh_runs;
      DROP TABLE IF EXISTS source_config_versions;
    `);
    ledger.close();
    ledger = new Ledger(workspace.databasePath);

    for (const table of ["greenhouse_form_snapshots", "greenhouse_manifests", "greenhouse_consents", "greenhouse_attempts", "greenhouse_outcomes", "source_config_versions", "refresh_runs", "listing_identities", "listing_observations", "listing_seen_events"]) {
      assert.notEqual(ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), undefined);
    }
    assert.notEqual(
      ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get("greenhouse_form_snapshots_no_update"),
      undefined,
    );
    assert.notEqual(
      ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?").get("source_config_versions_no_update"),
      undefined,
    );
    assert.equal(ledger.getActiveProfile().id, legacyVersion.id);

    const jobs = validateJobFile(await fixtureJson("jobs.synthetic.json"));
    const input = jobs[0];
    assert.ok(input !== undefined);
    ledger.createJobSnapshots([{ job: normalizeFixtureJob(input, "jobs.synthetic.json"), raw: input }]);
    const packet = await runApply(ledger, workspace, "Northstar Systems Platform Engineer");
    assert.equal(packet.packet.status, "review-required-no-submission");
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("optional ledger lookups normalize no-row behavior across supported node:sqlite versions", async () => {
  const workspace = await temporaryWorkspace();
  const ledger = new Ledger(join(workspace, "careerops.sqlite"));
  try {
    assert.throws(
      () => ledger.getActiveProfile(),
      (error: unknown) => error instanceof CareerOpsError && error.code === "PROFILE_REQUIRED",
    );
    assert.equal(ledger.getJobSnapshotById("job_missing"), undefined);
    assert.equal(ledger.getLatestJobSnapshotBySourceKey("greenhouse:missing:1"), undefined);
    assert.equal(ledger.getMatchForSnapshot("profile_missing", "job_missing"), undefined);
    assert.equal(ledger.getApplicationPacket("packet_missing"), undefined);
    assert.equal(ledger.getGreenhouseFormSnapshot("form_00000000-0000-0000-0000-000000000000"), undefined);
    assert.equal(ledger.getGreenhouseManifest("manifest_00000000-0000-0000-0000-000000000000"), undefined);
    assert.equal(ledger.getGreenhouseConsent("consent_00000000-0000-0000-0000-000000000000"), undefined);
    assert.equal(ledger.getGreenhouseAttemptByConsent("consent_00000000-0000-0000-0000-000000000000"), undefined);
    assert.equal(ledger.getGreenhouseAttemptById("attempt_00000000-0000-0000-0000-000000000000"), undefined);
    assert.equal(ledger.getGreenhouseOutcome("attempt_00000000-0000-0000-0000-000000000000"), undefined);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(workspace);
  }
});

test("ledger versions profiles, evidence, and job snapshots as immutable rows", async () => {
  const workspace = await temporaryWorkspace();
  const ledger = new Ledger(join(workspace, "careerops.sqlite"));
  try {
    const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
    const version = ledger.createProfileVersion(profile, "/external/profile.synthetic.json");
    const active = ledger.getActiveProfile();
    assert.equal(active.id, version.id);
    assert.equal(ledger.getEvidenceCards(version.id).length, 2);
    assert.ok(ledger.getAuditEvents().some((event) => event.eventType === "profile.imported"));

    assert.throws(() => {
      ledger.db.prepare("UPDATE profile_versions SET fingerprint = ? WHERE id = ?").run("tampered", version.id);
    }, /immutable/u);

    const jobs = validateJobFile(await fixtureJson("jobs.synthetic.json"));
    const input = jobs[0];
    assert.ok(input !== undefined);
    const snapshot = ledger.createJobSnapshots([{ job: normalizeFixtureJob(input, "jobs.synthetic.json"), raw: input }])[0];
    assert.ok(snapshot !== undefined);
    assert.throws(() => {
      ledger.db.prepare("UPDATE job_snapshots SET fetched_at = ? WHERE id = ?").run("tampered", snapshot.id);
    }, /immutable/u);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(workspace);
  }
});
