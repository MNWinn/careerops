import assert from "node:assert/strict";
import test from "node:test";

import { CareerOpsError } from "../src/errors.js";
import { extractGenericJobDocument, ingestGenericJobUrl } from "../src/url-ingest.js";

test("safe text extraction recognizes detailed JobPosting JSON-LD without executing document content", () => {
  const html = `<!doctype html><html><head><title>Ignored title</title>
    <script type="application/ld+json">{
      "@context":"https://schema.org",
      "@type":"JobPosting",
      "title":"Platform Engineer",
      "hiringOrganization":{"name":"Example Public Company"},
      "jobLocation":{"address":{"addressLocality":"Seattle","addressRegion":"Washington","addressCountry":"US"}},
      "employmentType":"FULL_TIME",
      "skills":"TypeScript, Node.js, Docker",
      "description":"<p>Build reliable developer platform services with TypeScript and Node.js. Work with Docker-based deployment systems, document operational practices, collaborate with teams, improve observability, and review production reliability requirements across our US engineering organization.</p>"
    }</script></head><body><script>globalThis.shouldNotRun = true;</script></body></html>`;
  const extracted = extractGenericJobDocument(
    "https://careers.example.test/jobs/platform",
    html,
    "text/html; charset=utf-8",
    "2025-01-01T00:00:00.000Z",
  );

  assert.equal(extracted.job.title, "Platform Engineer");
  assert.equal(extracted.job.company, "Example Public Company");
  assert.equal(extracted.job.country, "US");
  assert.equal(extracted.job.source.detailed, true);
  assert.ok(extracted.job.skills.includes("TypeScript"));
  assert.equal((globalThis as Record<string, unknown>).shouldNotRun, undefined);
});

test("short metadata-only pages become draft-limited instead of invented job detail", () => {
  const extracted = extractGenericJobDocument(
    "https://careers.example.test/jobs/short",
    "<html><head><title>Careers</title><meta name=description content='Learn more'></head><body>Learn more</body></html>",
    "text/html",
    "2025-01-01T00:00:00.000Z",
  );
  assert.equal(extracted.job.source.detailed, false);
  assert.equal(extracted.job.description, "Learn more");
});

test("generic URL ingestion rejects localhost before any request", async () => {
  await assert.rejects(
    () => ingestGenericJobUrl("http://localhost:3000/job"),
    (error: unknown) => error instanceof CareerOpsError && error.code === "URL_SAFETY_REJECTED",
  );
});
