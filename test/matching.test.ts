import assert from "node:assert/strict";
import test from "node:test";

import { normalizeFixtureJob } from "../src/jobs.js";
import { scoreJob } from "../src/matching.js";
import { validateJobFile, validateProfile } from "../src/validation.js";
import { fixtureJson } from "./helpers.js";

test("matching produces a transparent 100-point evidence-grounded fit for a compatible synthetic role", async () => {
  const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
  const jobs = validateJobFile(await fixtureJson("jobs.synthetic.json"));
  const input = jobs[0];
  assert.ok(input !== undefined);
  const job = normalizeFixtureJob(input, "jobs.synthetic.json", "2025-01-01T00:00:00.000Z");
  const result = scoreJob(profile, job);

  assert.equal(result.eligible, true);
  assert.equal(result.score, 100);
  assert.equal(result.confidence, "high");
  assert.equal(result.explanation.breakdown.role, 30);
  assert.equal(result.explanation.breakdown.skills, 35);
  assert.ok(result.explanation.matchedEvidence.some((item) => item.includes("TypeScript")));
  assert.equal(result.explanation.blockers.length, 0);
});

test("a clearly non-US role is persistable but blocked at score zero", async () => {
  const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
  const jobs = validateJobFile(await fixtureJson("jobs.synthetic.json"));
  const input = jobs[2];
  assert.ok(input !== undefined);
  const job = normalizeFixtureJob(input, "jobs.synthetic.json", "2025-01-01T00:00:00.000Z");
  const result = scoreJob(profile, job);

  assert.equal(job.country, "NON_US");
  assert.equal(result.eligible, false);
  assert.equal(result.score, 0);
  assert.ok(result.explanation.blockers.some((item) => item.includes("outside the United States")));
});
