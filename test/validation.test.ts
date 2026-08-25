import assert from "node:assert/strict";
import test from "node:test";

import { CareerOpsError } from "../src/errors.js";
import { validateJobFile, validateProfile } from "../src/validation.js";
import { fixtureJson } from "./helpers.js";

test("synthetic profile validates with explicit US-only constraints", async () => {
  const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
  assert.equal(profile.schemaVersion, 1);
  assert.equal(profile.constraints.usOnly, true);
  assert.equal(profile.evidence.length, 2);
  assert.deepEqual(profile.target.roles, ["Platform Engineer", "Developer Experience Engineer"]);
});

test("profile validation rejects a non-US-only configuration with actionable issues", async () => {
  const raw = await fixtureJson("profile.synthetic.json");
  assert.ok(raw !== null && typeof raw === "object");
  const invalid = structuredClone(raw) as Record<string, unknown>;
  invalid.constraints = {
    ...(invalid.constraints as Record<string, unknown>),
    usOnly: false,
  };

  assert.throws(
    () => validateProfile(invalid),
    (error: unknown) => {
      assert.ok(error instanceof CareerOpsError);
      assert.equal(error.code, "VALIDATION_ERROR");
      const issues = error.details.issues;
      assert.ok(Array.isArray(issues));
      return true;
    },
  );
});

test("job input accepts the portable wrapper and rejects unsupported fields", async () => {
  const jobs = validateJobFile(await fixtureJson("jobs.synthetic.json"));
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0]?.company, "Northstar Systems");

  assert.throws(
    () =>
      validateJobFile({
        schemaVersion: 1,
        jobs: [{ title: "Role", company: "Company", unsupported: true }],
      }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      validateJobFile({
        schemaVersion: 1,
        jobs: [{ title: "Role", company: "Company", url: "http://localhost/internal-job" }],
      }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "VALIDATION_ERROR",
  );
});
