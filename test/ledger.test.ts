import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import { normalizeFixtureJob } from "../src/jobs.js";
import { Ledger } from "../src/ledger.js";
import { validateJobFile, validateProfile } from "../src/validation.js";
import { fixtureJson, removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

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
