import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { resolveKnownJob, runApply } from "../src/apply.js";
import { CareerOpsError } from "../src/errors.js";
import { assessLocation } from "../src/location.js";
import { normalizeFixtureJob, normalizeGreenhouseBoard } from "../src/jobs.js";
import { Ledger } from "../src/ledger.js";
import { scoreJob } from "../src/matching.js";
import { extractGenericJobDocument, ingestGenericJobUrl, isPrivateAddress } from "../src/url-ingest.js";
import { isSupportedTextContentType } from "../src/url-safety.js";
import { validateProfile } from "../src/validation.js";
import { assertExternalDataFile, openWorkspace } from "../src/workspace.js";
import { fixtureJson, projectRoot, removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

function basicJobInput(overrides: Record<string, unknown> = {}): {
  id: string;
  title: string;
  company: string;
  location: string;
  country: string;
  description: string;
  skills: string[];
  remote: boolean;
  employmentType: string;
  salaryMinUsd: number;
} {
  return {
    id: "same",
    title: "Platform Engineer",
    company: "Example Company",
    location: "Indianapolis, Indiana",
    country: "United States",
    description: "Build TypeScript platform systems with Node.js, Docker, PostgreSQL, AWS, reliable operating practices, and documented production tooling for engineering teams.",
    skills: ["TypeScript", "Node.js"],
    remote: false,
    employmentType: "full-time",
    salaryMinUsd: 150000,
    ...overrides,
  } as ReturnType<typeof basicJobInput>;
}

test("CIDR-aware URL checks reject mapped IPv6 loopback and the full IPv6 link-local range before fetch", async () => {
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateAddress("::ffff:c0a8:0001"), true);
  assert.equal(isPrivateAddress("fe90::1"), true);
  assert.equal(isPrivateAddress("fec0::1"), true);

  for (const url of ["http://[::ffff:7f00:1]/job", "http://[fe90::1]/job"]) {
    await assert.rejects(
      () => ingestGenericJobUrl(url),
      (error: unknown) => error instanceof CareerOpsError && error.code === "URL_SAFETY_REJECTED",
    );
  }
});

test("generic URL ingestion rejects binary content without retaining a draft packet body", async () => {
  assert.equal(isSupportedTextContentType("application/pdf"), false);
  assert.equal(isSupportedTextContentType("text/html; charset=utf-8"), true);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("%PDF-not-a-job", {
    status: 200,
    headers: { "content-type": "application/pdf" },
  })) as typeof fetch;
  try {
    await assert.rejects(
      () => ingestGenericJobUrl("https://8.8.8.8/jobs/1"),
      (error: unknown) => error instanceof CareerOpsError && error.code === "URL_CONTENT_UNSUPPORTED",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stored generic URLs remove unknown query data and reject sensitive query data", () => {
  const extracted = extractGenericJobDocument(
    "https://careers.example.test/jobs/1?gh_jid=42&utm_source=mail",
    "<html><head><title>Platform Engineer</title></head><body>Short source</body></html>",
    "text/html",
    "2025-01-01T00:00:00.000Z",
  );
  assert.equal(extracted.job.source.sourceUrl, "https://careers.example.test/jobs/1?gh_jid=42");
  assert.throws(
    () => extractGenericJobDocument("https://careers.example.test/jobs/1?client_secret=x", "", "text/plain"),
    (error: unknown) => error instanceof CareerOpsError && error.code === "URL_SAFETY_REJECTED",
  );
});

test("JSON-LD only maps explicitly annual USD salaries into salaryMinUsd", () => {
  const source = (currency: string, unitText: string) => JSON.stringify({
    "@context": "https://schema.org",
    "@type": "JobPosting",
    title: "Platform Engineer",
    baseSalary: { currency, value: { minValue: 200000, unitText } },
  });
  assert.equal(
    extractGenericJobDocument("https://careers.example.test/usd", source("USD", "YEAR"), "application/ld+json").job.salaryMinUsd,
    200000,
  );
  assert.equal(
    extractGenericJobDocument("https://careers.example.test/jpy", source("JPY", "YEAR"), "application/ld+json").job.salaryMinUsd,
    undefined,
  );
  assert.equal(
    extractGenericJobDocument("https://careers.example.test/hourly", source("USD", "HOUR"), "application/ld+json").job.salaryMinUsd,
    undefined,
  );
});

test("Greenhouse URL normalization rejects unsafe listing URLs before persistence", () => {
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", {
      jobs: [{ id: 1, title: "Platform Engineer", absolute_url: "javascript:alert(1)", location: { name: "Seattle, WA" } }],
    }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", {
      jobs: [{ id: 2, title: "Platform Engineer", absolute_url: "https://jobs.example.test/2?email=person@example.test", location: { name: "Seattle, WA" } }],
    }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  assert.throws(
    () => normalizeGreenhouseBoard("exampleboard", {
      jobs: [{ id: 3, title: "Platform Engineer", absolute_url: "http://localhost/jobs/3", location: { name: "Seattle, WA" } }],
    }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
});

test("fixture source keys remain distinct across files and full records", () => {
  const first = normalizeFixtureJob(basicJobInput(), "/tmp/source-a/jobs.json");
  const second = normalizeFixtureJob(basicJobInput(), "/tmp/source-b/jobs.json");
  const idlessFirst = normalizeFixtureJob(basicJobInput({ id: undefined, description: "one" }), "/tmp/source-a/jobs.json");
  const idlessSecond = normalizeFixtureJob(basicJobInput({ id: undefined, description: "two" }), "/tmp/source-a/jobs.json");
  assert.notEqual(first.source.sourceKey, second.source.sourceKey);
  assert.notEqual(idlessFirst.source.sourceKey, idlessSecond.source.sourceKey);
});

test("location parsing uses exact canonical state codes and leaves ambiguous state names unknown", async () => {
  assert.deepEqual(assessLocation("Indianapolis, Indiana"), { country: "US", usState: "IN" });
  assert.deepEqual(assessLocation("Tbilisi, Georgia"), { country: "NON_US" });
  assert.deepEqual(assessLocation("Atlanta, Georgia"), { country: "UNKNOWN" });
  assert.deepEqual(assessLocation("Washington, DC"), { country: "US", usState: "DC" });
  assert.deepEqual(assessLocation("Charleston, West Virginia"), { country: "US", usState: "WV" });
  assert.deepEqual(assessLocation("Toronto, Canada", "United States"), { country: "UNKNOWN" });

  const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
  profile.constraints.allowedStates = ["Virginia"];
  const westVirginia = normalizeFixtureJob(basicJobInput({ location: "Charleston, West Virginia", country: "United States" }), "/tmp/states.json");
  const result = scoreJob(profile, westVirginia);
  assert.equal(result.eligible, false);
  assert.equal(result.score, 0);
  assert.ok(result.explanation.blockers.some((blocker) => blocker.includes("outside the profile's allowed US states")));

  profile.constraints.allowedStates = ["Washington"];
  const districtOfColumbia = normalizeFixtureJob(basicJobInput({ location: "Washington, DC", country: "United States" }), "/tmp/dc.json");
  assert.equal(scoreJob(profile, districtOfColumbia).eligible, false);
});

test("known-job resolution requires an exact title or company plus title and only suggests fuzzy names", () => {
  const snapshot = {
    id: "snapshot-1",
    createdAt: "2025-01-01T00:00:00.000Z",
    job: normalizeFixtureJob(basicJobInput(), "/tmp/known.json"),
    raw: {},
  };
  assert.equal(resolveKnownJob("Platform Engineer", [snapshot]).id, snapshot.id);
  assert.throws(
    () => resolveKnownJob("engineer", [snapshot]),
    (error: unknown) => {
      assert.ok(error instanceof CareerOpsError);
      assert.equal(error.code, "JOB_NOT_FOUND");
      assert.ok(Array.isArray(error.details.suggestions));
      return true;
    },
  );
});

test("failed packet staging removes archives and packet files before any application ledger row", async () => {
  const root = await temporaryWorkspace();
  const archiveDirectory = join(root, "archives");
  const packetPathThatIsAFile = join(root, "packets-file");
  const ledger = new Ledger(join(root, "careerops.sqlite"));
  try {
    await mkdir(archiveDirectory);
    await writeFile(packetPathThatIsAFile, "not a directory", "utf8");
    const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
    const version = ledger.createProfileVersion(profile, "/external/profile.json");
    const job = normalizeFixtureJob(basicJobInput(), "/tmp/staged.json");
    ledger.createJobSnapshots([{ job, raw: {} }]);

    await assert.rejects(
      () => runApply(ledger, {
        root,
        databasePath: join(root, "careerops.sqlite"),
        packetsPath: packetPathThatIsAFile,
        archivesPath: archiveDirectory,
        submissionsPath: join(root, "submissions"),
        submissionFormsPath: join(root, "submissions", "forms"),
        submissionManifestsPath: join(root, "submissions", "manifests"),
        submissionConsentsPath: join(root, "submissions", "consents"),
      }, "Platform Engineer"),
    );

    assert.deepEqual(await readdir(archiveDirectory), []);
    const row = ledger.db.prepare("SELECT COUNT(*) AS count FROM application_packets").get() as { count: number };
    assert.equal(row.count, 0);
    assert.equal(ledger.getActiveProfile().id, version.id);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("a failed ledger write compensates promoted packet artifacts", async () => {
  const root = await temporaryWorkspace();
  const archiveDirectory = join(root, "archives");
  const packetDirectory = join(root, "packets");
  const ledger = new Ledger(join(root, "careerops.sqlite"));
  try {
    await Promise.all([mkdir(archiveDirectory), mkdir(packetDirectory)]);
    const profile = validateProfile(await fixtureJson("profile.synthetic.json"));
    ledger.createProfileVersion(profile, "/external/profile.json");
    ledger.createJobSnapshots([{ job: normalizeFixtureJob(basicJobInput(), "/tmp/ledger-failure.json"), raw: {} }]);
    ledger.createApplicationPacket = () => {
      throw new Error("forced ledger failure");
    };

    await assert.rejects(
      () => runApply(ledger, {
        root,
        databasePath: join(root, "careerops.sqlite"),
        packetsPath: packetDirectory,
        archivesPath: archiveDirectory,
        submissionsPath: join(root, "submissions"),
        submissionFormsPath: join(root, "submissions", "forms"),
        submissionManifestsPath: join(root, "submissions", "manifests"),
        submissionConsentsPath: join(root, "submissions", "consents"),
      }, "Platform Engineer"),
      /forced ledger failure/u,
    );
    assert.deepEqual(await readdir(packetDirectory), []);
    assert.deepEqual(await readdir(archiveDirectory), []);
    const row = ledger.db.prepare("SELECT COUNT(*) AS count FROM application_packets").get() as { count: number };
    assert.equal(row.count, 0);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("normalizers remove terminal control characters before listing fields can be rendered", () => {
  const job = normalizeFixtureJob(
    basicJobInput({ title: "Platform\u001b]0;owned\u0007 Engineer", company: "Example\u001b[31m Company" }),
    "/tmp/control.json",
  );
  assert.equal(job.title.includes("\u001b"), false);
  assert.equal(job.company.includes("\u001b"), false);
});

test("workspace and operational input files are rejected inside arbitrary Git work trees", async () => {
  const root = await temporaryWorkspace();
  const repository = join(root, "another-project");
  const workspace = join(repository, "careerops-workspace");
  const profile = join(repository, "profile.json");
  try {
    await mkdir(join(repository, ".git"), { recursive: true });
    await writeFile(profile, "{}", "utf8");
    await assert.rejects(
      () => openWorkspace(workspace, join(root, "careerops-checkout")),
      (error: unknown) => error instanceof CareerOpsError && error.code === "EXTERNAL_WORKSPACE_REQUIRED",
    );
    await assert.rejects(
      () => assertExternalDataFile(profile, "--profile"),
      (error: unknown) => error instanceof CareerOpsError && error.code === "EXTERNAL_DATA_PATH_REQUIRED",
    );
    const fixture = join(projectRoot, "fixtures", "profile.synthetic.json");
    assert.equal(await assertExternalDataFile(fixture, "--profile"), fixture);
  } finally {
    await removeTemporaryWorkspace(root);
  }
});
