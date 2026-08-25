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

test("Greenhouse public board fetch pins the documented anonymous JSON endpoint", async () => {
  const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
  const payload = await fetchGreenhouseBoard("exampleboard", (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ input: String(input), init });
    return new Response(JSON.stringify({ jobs: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  assert.deepEqual(payload, { jobs: [] });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.input, "https://boards-api.greenhouse.io/v1/boards/exampleboard/jobs?content=true");
  assert.equal(call.init?.credentials, "omit");
  assert.equal(call.init?.redirect, "error");
  assert.equal(new Headers(call.init?.headers).has("authorization"), false);
  assert.equal(new Headers(call.init?.headers).has("cookie"), false);
  await assert.rejects(
    () => fetchGreenhouseBoard("exampleboard", (async () => new Response("not json", { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  await assert.rejects(
    () => fetchGreenhouseBoard("exampleboard", (async () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": "1000001" } })) as typeof fetch),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
});

test("invalid Greenhouse board tokens fail before a network request", async () => {
  await assert.rejects(
    () => fetchGreenhouseBoard("invalid/token"),
    (error: unknown) => error instanceof CareerOpsError && error.code === "INVALID_ARGUMENT",
  );
});

test("Greenhouse source keys validate job-post IDs and reject duplicate public records", () => {
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", { jobs: [{ id: "internal-id", title: "Role" }] }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", {
      jobs: [
        { id: 42, title: "One" },
        { id: 42, title: "Two" },
      ],
    }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", { jobs: [{ id: Number.MAX_SAFE_INTEGER + 1, title: "Unsafe numeric ID" }] }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
});
