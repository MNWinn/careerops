import assert from "node:assert/strict";
import test from "node:test";

import { CareerOpsError } from "../src/errors.js";
import { fetchGreenhouseBoard, inferCountry, normalizeGreenhouseBoard } from "../src/jobs.js";

test("Greenhouse normalization is limited to public-board-shaped records and records source metadata", () => {
  const jobs = normalizeGreenhouseBoard(
    "exampleboard",
    {
      jobs: [
        {
          id: 42,
          title: "Platform Engineer",
          absolute_url: "https://boards.greenhouse.io/exampleboard/jobs/42",
          location: { name: "Remote — United States" },
          departments: [{ name: "Engineering" }],
          content:
            "<p>Build TypeScript and Node.js platform services with Docker on AWS. Document operational practices, improve reliability, collaborate with engineering teams, and maintain thoughtful production systems for developers across the United States.</p>",
        },
      ],
    },
    "2025-01-01T00:00:00.000Z",
  );

  const job = jobs[0];
  assert.ok(job !== undefined);
  assert.equal(job.source.type, "greenhouse-public-api");
  assert.equal(job.source.freshness, "live-public-api");
  assert.equal(job.source.sourceKey, "greenhouse:exampleboard:42");
  assert.equal(job.country, "US");
  assert.ok(job.skills.includes("TypeScript"));
});

test("country inference stays conservative around ordinary words that resemble state abbreviations", () => {
  assert.equal(inferCountry("Remote in Europe"), "NON_US");
  assert.equal(inferCountry("Remote in a timezone"), "UNKNOWN");
  assert.equal(inferCountry("Springfield, IL"), "US");
});

test("invalid Greenhouse board tokens fail before a network request", async () => {
  await assert.rejects(
    () => fetchGreenhouseBoard("invalid/token"),
    (error: unknown) => error instanceof CareerOpsError && error.code === "INVALID_ARGUMENT",
  );
});
