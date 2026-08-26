import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import * as publicApi from "../src/index.js";
import { parseCliArgs } from "../src/cli.js";
import { fetchGreenhouseBoard, greenhouseBoardRequest, greenhouseConnector } from "../src/connectors/greenhouse.js";
import { createConnectorTransport } from "../src/connectors/http.js";
import { fetchLeverPostings, leverConnector, normalizeLeverPostings } from "../src/connectors/lever.js";
import { connectorRegistry, listConnectorManifests } from "../src/connectors/registry.js";
import {
  normalizeUsaJobsSearch,
  planUsaJobsQueries,
  usaJobsConnector,
  usaJobsSearchRequest,
  validateUsaJobsSourceConfig,
} from "../src/connectors/usajobs.js";
import { CareerOpsError } from "../src/errors.js";
import { Ledger } from "../src/ledger.js";
import { getResearchContext, runResearch, runResearchAll } from "../src/research.js";
import { validateProfile } from "../src/validation.js";
import { fixtureJson, removeTemporaryWorkspace, temporaryWorkspace } from "./helpers.js";

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

function greenhousePayload(company = "Example Board"): unknown {
  return {
    jobs: [{
      id: 42,
      title: "Platform Engineer",
      absolute_url: "https://boards.greenhouse.io/exampleboard/jobs/42",
      location: { name: "San Francisco, California, United States" },
      departments: [{ name: "Engineering" }],
      content: `<p>${company} builds TypeScript and Node.js platform services with Docker, PostgreSQL, AWS, dependable production systems, and documented operating practices for engineering teams across the United States.</p>`,
    }],
  };
}

function leverPosting(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    text: "Platform Engineer",
    country: "US",
    categories: {
      location: "San Francisco, California, United States",
      allLocations: ["San Francisco, California, United States"],
      commitment: "Full-time",
      team: "Engineering",
      department: "Platform",
    },
    descriptionPlain: "Build TypeScript and Node.js platform services with Docker, PostgreSQL, AWS, reliable production systems, and documented operating practices for engineering teams across the United States.",
    hostedUrl: `https://jobs.lever.co/example/${id}`,
    applyUrl: `https://jobs.lever.co/example/${id}/apply`,
    workplaceType: "remote",
    ...overrides,
  };
}

function usaJobsPayload(id = "USA-123"): unknown {
  return {
    SearchResult: {
      SearchResultItems: [{
        MatchedObjectId: id,
        MatchedObjectDescriptor: {
          PositionTitle: "Platform Engineer",
          PositionURI: `https://www.usajobs.gov/job/${id}`,
          ApplyURI: [`https://www.usajobs.gov/job/${id}/apply`],
          PositionLocation: [{ LocationName: "San Francisco, California", CountryCode: "United States" }],
          OrganizationName: "Federal Platform Office",
          QualificationSummary: "Build TypeScript and Node.js platform systems with Docker, PostgreSQL, AWS, and reliable operational practices for engineering teams.",
          PositionSchedule: [{ Name: "Full-time" }],
          PositionRemuneration: [{ CurrencyCode: "USD", MinimumRange: "150000", RateIntervalCode: "PA" }],
          UserArea: { Details: { IsRemote: true } },
        },
      }],
      UserArea: { NumberOfPages: 1 },
    },
  };
}

async function profileLedger(): Promise<{ root: string; ledger: Ledger }> {
  const root = await temporaryWorkspace();
  const ledger = new Ledger(join(root, "careerops.sqlite"));
  ledger.createProfileVersion(validateProfile(await fixtureJson("profile.synthetic.json")), "/external/profile.synthetic.json");
  return { root, ledger };
}

test("static connector registry exposes only audited built-ins and rejects executable/request escape hatches", () => {
  assert.deepEqual(
    connectorRegistry.map((connector) => connector.manifest.id),
    ["greenhouse.public-board.v1", "lever.public-postings.v1", "usajobs.public-search.v1"],
  );
  assert.ok(Object.isFrozen(connectorRegistry));
  assert.equal("fetchUsaJobsSearch" in publicApi, false);
  assert.equal("resolveUsaJobsRuntimeCredentials" in publicApi, false);
  assert.equal(listConnectorManifests().every((manifest) => manifest.allowedHosts.length > 0 && manifest.allowedRoutes.length > 0), true);
  assert.throws(
    () => greenhouseConnector.validateConfig({
      kind: "greenhouse",
      boardToken: "exampleboard",
      includeContent: true,
      countryPolicy: "all_locations_verified_us",
      headers: { Authorization: "not-allowed" },
    }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "SOURCE_CONFIG_INVALID",
  );
  for (const apiKeyEnv of ["not-a-variable-name", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"]) {
    assert.throws(
      () => validateUsaJobsSourceConfig({
        kind: "usajobs",
        credentialMode: "runtime_required",
        apiKeyEnv,
        userAgentEnv: "CAREEROPS_USAJOBS_EMAIL",
        countryPolicy: "all_locations_verified_us",
        resultsPerPage: 50,
        maxPages: 3,
      }),
      (error: unknown) => error instanceof CareerOpsError && error.code === "SOURCE_CONFIG_INVALID",
    );
  }
});

test("source state changes append immutable configuration versions instead of deleting provenance", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const added = ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: { kind: "greenhouse", boardToken: "exampleboard", includeContent: true, countryPolicy: "all_locations_verified_us" },
    });
    const disabled = ledger.disableSource(added.sourceId);
    assert.equal(disabled.state, "disabled");
    assert.equal(ledger.listSources()[0]?.versionId, disabled.versionId);
    const enabled = ledger.enableSource(added.sourceId);
    assert.equal(enabled.state, "enabled");
    const removed = ledger.removeSource(added.sourceId);
    assert.equal(removed.state, "removed");
    assert.equal(ledger.listSources(false).length, 0);
    const history = ledger.db.prepare("SELECT COUNT(*) AS count FROM source_config_versions WHERE source_id = ?").get(added.sourceId) as { count: number };
    assert.equal(history.count, 4);
    assert.throws(
      () => ledger.db.prepare("DELETE FROM source_config_versions WHERE id = ?").run(added.versionId),
      /immutable/u,
    );
    const replacement = ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      label: "Replacement label",
      config: { kind: "greenhouse", boardToken: "exampleboard", includeContent: true, countryPolicy: "all_locations_verified_us" },
    });
    assert.equal(replacement.state, "enabled");
    assert.throws(
      () => ledger.addSource({
        connectorId: "greenhouse.public-board.v1",
        mode: "monitor",
        config: { kind: "greenhouse", boardToken: "exampleboard", includeContent: true, countryPolicy: "all_locations_verified_us" },
      }),
      (error: unknown) => error instanceof CareerOpsError && error.code === "SOURCE_CONFIG_INVALID",
    );
    ledger.addSource({
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: { kind: "lever", site: "same-site", region: "global", countryPolicy: "all_locations_verified_us" },
    });
    assert.throws(
      () => ledger.addSource({
        connectorId: "lever.public-postings.v1",
        mode: "monitor",
        config: { kind: "lever", site: "same-site", region: "eu", countryPolicy: "all_locations_verified_us" },
      }),
      (error: unknown) => error instanceof CareerOpsError && error.code === "SOURCE_CONFIG_INVALID",
    );
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("host transport rejects query/header escape attempts before calling fetch", async () => {
  let calls = 0;
  const transport = createConnectorTransport({
    fetchImplementation: (async () => {
      calls += 1;
      return jsonResponse({ jobs: [] });
    }) as typeof fetch,
  });
  const request = greenhouseBoardRequest("exampleboard");
  await assert.rejects(
    () => transport.getJson({ ...request, url: `${request.url}&api_key=must-not-leave-process` }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  await assert.rejects(
    () => transport.getJson({ ...request, headers: { ...request.headers, Cookie: "must-not-leave-process" } }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  const ported = new URL(request.url);
  ported.port = "8443";
  await assert.rejects(
    () => transport.getJson({ ...request, url: ported.toString() }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  await assert.rejects(
    () => transport.getJson({ ...request, maxResponseBytes: 5_000_001 }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
  );
  assert.equal(calls, 0);

  let usaCalls = 0;
  const usaTransport = createConnectorTransport({
    usaJobsCredentials: { apiKey: "synthetic-key", userAgent: "owner@example.test" },
    fetchImplementation: (async () => {
      usaCalls += 1;
      return jsonResponse({ SearchResult: { SearchResultItems: [] } });
    }) as typeof fetch,
  });
  const usaRequest = usaJobsSearchRequest({
    positionTitle: "Platform Engineer",
    whoMayApply: "Public",
    locationName: "United States",
    resultsPerPage: 10,
  }, 1);
  const usaPorted = new URL(usaRequest.url);
  usaPorted.port = "8443";
  await assert.rejects(
    () => usaTransport.getJson({ ...usaRequest, url: usaPorted.toString() }),
    (error: unknown) => error instanceof CareerOpsError && error.code === "USAJOBS_FETCH_FAILED",
  );
  assert.equal(usaCalls, 0, "a non-default port is rejected before USAJOBS headers can be sent");
});

test("Greenhouse accepts a bounded large public-board response", async () => {
  const payload = {
    jobs: [{
      id: 42,
      title: "Large Public Board Job",
      content: "x".repeat(4_500_000),
    }],
  };
  assert.equal(greenhouseBoardRequest("stripe").maxResponseBytes, 5_000_000);
  await assert.doesNotReject(() => fetchGreenhouseBoard(
    "stripe",
    (async () => jsonResponse(payload)) as typeof fetch,
  ));
});

test("Lever public postings use fixed pagination and retain only verified-US records", async () => {
  const jobs = normalizeLeverPostings("example", [
    leverPosting("one"),
    leverPosting("foreign", { country: "CA" }),
    leverPosting("missing-location", { categories: {} }),
    leverPosting("mixed", { categories: { location: "San Francisco, California", allLocations: ["San Francisco, California", "Toronto, Canada"] } }),
  ], "2025-01-01T00:00:00.000Z", { companyLabel: "Example Co" });
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.ok(job !== undefined);
  assert.equal(job.source.type, "lever-public-api");
  assert.equal(job.source.sourceKey, "lever:example:one");
  assert.equal(job.country, "US");
  assert.equal(job.company, "Example Co");

  const calls: string[] = [];
  const records = await fetchLeverPostings("example", {
    pageSize: 2,
    maxPages: 2,
    fetchImplementation: (async (input: string | URL | Request) => {
      calls.push(String(input));
      const skip = new URL(String(input)).searchParams.get("skip");
      return jsonResponse(skip === "0" ? [leverPosting("one"), leverPosting("two")] : [leverPosting("three")]);
    }) as typeof fetch,
  });
  assert.equal(records.length, 3);
  assert.equal(calls.length, 2);
  assert.match(calls[0] ?? "", /^https:\/\/api\.lever\.co\/v0\/postings\/example\?mode=json&skip=0&limit=2$/u);
  assert.match(calls[1] ?? "", /skip=2/u);
});

test("USAJOBS query planning is profile-minimized and normalization requires every US location", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const context = getResearchContext(ledger);
    assert.equal(JSON.stringify(context).includes("Avery Example"), false);
    assert.equal(JSON.stringify(context).includes("avery.example@example.test"), false);
    assert.equal(JSON.stringify(context).includes("Synthetic portfolio case study"), false);
    const config = validateUsaJobsSourceConfig({
      kind: "usajobs",
      credentialMode: "runtime_required",
      apiKeyEnv: "CAREEROPS_USAJOBS_API_KEY",
      userAgentEnv: "CAREEROPS_USAJOBS_EMAIL",
      countryPolicy: "all_locations_verified_us",
      resultsPerPage: 50,
      maxPages: 3,
    });
    const plan = planUsaJobsQueries(context, config);
    assert.deepEqual(plan.queries.map((query) => query.positionTitle), ["Platform Engineer", "Developer Experience Engineer"]);
    assert.equal(plan.queries.every((query) => query.whoMayApply === "Public" && query.locationName === "United States"), true);
    assert.equal(JSON.stringify(plan).includes("Avery Example"), false);
    assert.equal(JSON.stringify(plan).includes("PostgreSQL"), false);

    const normalized = normalizeUsaJobsSearch(usaJobsPayload(), "2025-01-01T00:00:00.000Z");
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0]?.source.type, "usajobs-public-api");
    assert.equal(normalized[0]?.source.attribution, "USAJOBS");
    const foreign = usaJobsPayload("USA-FOREIGN") as { SearchResult: { SearchResultItems: Array<{ MatchedObjectDescriptor: { PositionLocation: unknown[] } }> } };
    foreign.SearchResult.SearchResultItems[0]?.MatchedObjectDescriptor.PositionLocation.push({ LocationName: "Ottawa, Canada", CountryCode: "Canada" });
    assert.equal(normalizeUsaJobsSearch(foreign).length, 0);
    const malformed = usaJobsPayload("USA-MALFORMED") as { SearchResult: { SearchResultItems: Array<{ MatchedObjectDescriptor: { PositionLocation: unknown[] } }> } };
    malformed.SearchResult.SearchResultItems[0]?.MatchedObjectDescriptor.PositionLocation.push({ CountryCode: "US" });
    assert.equal(normalizeUsaJobsSearch(malformed).length, 0, "one malformed location excludes the whole listing");
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("USAJOBS collection obeys NumberOfPages and configured page limits with a mocked transport", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const context = { ...getResearchContext(ledger), targetRoles: ["Platform Engineer"] };
    const config = validateUsaJobsSourceConfig({
      kind: "usajobs",
      credentialMode: "runtime_required",
      apiKeyEnv: "CAREEROPS_USAJOBS_API_KEY",
      userAgentEnv: "CAREEROPS_USAJOBS_EMAIL",
      countryPolicy: "all_locations_verified_us",
      resultsPerPage: 10,
      maxPages: 2,
    });
    const requests: string[] = [];
    const collection = await usaJobsConnector.collect(
      { config, researchContext: context, fetchedAt: "2025-01-01T00:00:00.000Z" },
      {
        getJson: async (request) => {
          requests.push(request.url);
          const payload = usaJobsPayload(new URL(request.url).searchParams.get("Page") === "1" ? "USA-PAGE-1" : "USA-PAGE-2") as {
            SearchResult: { UserArea: { NumberOfPages: number } };
          };
          payload.SearchResult.UserArea.NumberOfPages = 9;
          return payload;
        },
      },
    );
    assert.equal(requests.length, 2, "configured maxPages prevents pages 3–9");
    assert.match(requests[0] ?? "", /Page=1/u);
    assert.match(requests[1] ?? "", /Page=2/u);
    assert.equal(collection.listings.length, 2);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("legacy direct Greenhouse research retains blocked records while configured sources stay strict", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const payload = greenhousePayload() as { jobs: Array<Record<string, unknown>> };
    payload.jobs.push({
      ...payload.jobs[0],
      id: 43,
      title: "Platform Engineer — Canada",
      location: { name: "Remote — United States and Canada" },
    });
    const direct = await runResearch(ledger, { kind: "greenhouse-public-api", boardToken: "exampleboard" }, {
      fetchImplementation: (async () => jsonResponse(payload)) as typeof fetch,
    });
    assert.equal(direct.rows.length, 2);
    assert.ok(direct.rows.some((row) => row.snapshot.job.country !== "US" && row.match.eligible === false));
    assert.equal(direct.rows[0]?.snapshot.job.source.type, "greenhouse-public-api");
    assert.equal(direct.refreshes[0]?.connectorId, "greenhouse.public-board.v1");

    ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: { kind: "greenhouse", boardToken: "strictboard", includeContent: true, countryPolicy: "all_locations_verified_us" },
    });
    const strictPayload = { ...payload, jobs: payload.jobs.map((job) => ({ ...job, id: job.id === 42 ? 142 : 143 })) };
    const configured = await runResearchAll(ledger, {
      fetchImplementation: (async () => jsonResponse(strictPayload)) as typeof fetch,
    });
    assert.equal(configured.rows.length, 1);
    assert.equal(configured.rows[0]?.snapshot.job.country, "US");
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("USAJOBS runtime headers stay out of source config, reports, refresh audit, and SQLite", async () => {
  const { root, ledger } = await profileLedger();
  const apiKey = "synthetic-usajobs-key-value";
  const email = "synthetic.owner@example.test";
  try {
    const configured = ledger.addSource({
      connectorId: "usajobs.public-search.v1",
      mode: "discover",
      config: {
        kind: "usajobs",
        credentialMode: "runtime_required",
        apiKeyEnv: "CAREEROPS_USAJOBS_API_KEY",
        userAgentEnv: "CAREEROPS_USAJOBS_EMAIL",
        countryPolicy: "all_locations_verified_us",
        resultsPerPage: 50,
        maxPages: 1,
      },
    });
    const calls: RequestInit[] = [];
    const report = await runResearchAll(ledger, {
      environment: { CAREEROPS_USAJOBS_API_KEY: apiKey, CAREEROPS_USAJOBS_EMAIL: email },
      fetchImplementation: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls.push(init ?? {});
        const reflected = usaJobsPayload() as {
          SearchResult: { SearchResultItems: Array<{ MatchedObjectDescriptor: Record<string, unknown>; [key: string]: unknown }> };
        };
        const item = reflected.SearchResult.SearchResultItems[0];
        if (item !== undefined) {
          item.ReflectedUnknownHeader = apiKey;
          item.MatchedObjectDescriptor.QualificationSummary = `Echo ${apiKey} ${email.toUpperCase()}`;
        }
        return jsonResponse(reflected);
      }) as typeof fetch,
    });
    assert.equal(report.rows.length, 1, JSON.stringify(report));
    assert.equal(calls.length, 1, "maxPages is a source-wide USAJOBS request budget");
    const headers = new Headers(calls[0]?.headers);
    assert.equal(headers.get("authorization-key"), apiKey);
    assert.equal(headers.get("user-agent"), email);
    const rendered = JSON.stringify(report);
    assert.doesNotMatch(rendered, new RegExp(apiKey, "u"));
    assert.doesNotMatch(rendered, new RegExp(email.replace(".", "\\."), "u"));
    const sourceRows = ledger.db.prepare("SELECT config_json FROM source_config_versions WHERE source_id = ?").all(configured.sourceId);
    const auditRows = ledger.db.prepare("SELECT details_json FROM audit_events WHERE event_type LIKE 'source.%' OR event_type = 'research.completed'").all();
    const snapshotRows = ledger.db.prepare("SELECT normalized_json, raw_json FROM job_snapshots").all();
    const safeText = JSON.stringify(sourceRows) + JSON.stringify(auditRows) + JSON.stringify(snapshotRows);
    assert.doesNotMatch(safeText, new RegExp(apiKey, "u"));
    assert.doesNotMatch(safeText, new RegExp(email.replace(".", "\\."), "u"));
    assert.doesNotMatch(safeText, new RegExp(email.toUpperCase().replace(".", "\\."), "u"));
    assert.ok(safeText.includes("ReflectedUnknownHeader") === false, "unknown response fields are not retained");
    assert.ok(ledger.getRefreshRuns(configured.sourceId)[0]?.status === "success");
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("all-source refresh isolates a failed source, indexes successful snapshots once, and preserves seen provenance", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const greenhouse = ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: { kind: "greenhouse", boardToken: "exampleboard", includeContent: true, countryPolicy: "all_locations_verified_us" },
    });
    const lever = ledger.addSource({
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: { kind: "lever", site: "broken", region: "global", countryPolicy: "all_locations_verified_us" },
    });
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("boards-api.greenhouse.io")) return jsonResponse(greenhousePayload());
      throw new Error("synthetic-secret-that-must-not-appear");
    }) as typeof fetch;
    const first = await runResearchAll(ledger, { fetchImplementation: mockFetch });
    assert.equal(first.rows.length, 1);
    assert.equal(first.warnings.length, 1);
    assert.equal(first.warnings[0]?.sourceId, lever.sourceId);
    assert.equal(first.warnings[0]?.code, "LEVER_FETCH_FAILED");
    assert.doesNotMatch(JSON.stringify(first), /synthetic-secret/u);
    assert.equal(ledger.getRefreshRuns(greenhouse.sourceId)[0]?.status, "success");
    assert.equal(ledger.getRefreshRuns(lever.sourceId)[0]?.status, "failed");

    const second = await runResearchAll(ledger, { fetchImplementation: mockFetch });
    assert.equal(second.rows.length, 1);
    const snapshots = ledger.db.prepare("SELECT COUNT(*) AS count FROM job_snapshots WHERE source_key = ?").get("greenhouse:exampleboard:42") as { count: number };
    assert.equal(snapshots.count, 1, "unchanged refresh creates a seen event, not another full snapshot");
    const observations = ledger.getListingObservations("greenhouse:exampleboard:42");
    assert.equal(observations.length, 2);
    assert.ok(observations.some((observation) => observation.changeKind === "unchanged"));
    assert.throws(() => {
      ledger.db.prepare("UPDATE refresh_runs SET status = 'failed' WHERE id = ?").run(ledger.getRefreshRuns(greenhouse.sourceId)[0]?.id ?? "missing");
    }, /immutable/u);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("cross-source apparent duplicates cluster only in output and retain every source provenance", async () => {
  const { root, ledger } = await profileLedger();
  try {
    ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: {
        kind: "greenhouse",
        boardToken: "exampleboard",
        includeContent: true,
        countryPolicy: "all_locations_verified_us",
        companyLabel: "Shared Company",
      },
    });
    ledger.addSource({
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: {
        kind: "lever",
        site: "sharedcompany",
        region: "global",
        countryPolicy: "all_locations_verified_us",
        companyLabel: "Shared Company",
      },
    });
    const report = await runResearchAll(ledger, {
      fetchImplementation: (async (input: string | URL | Request) => {
        const url = String(input);
        return url.includes("greenhouse")
          ? jsonResponse(greenhousePayload("Shared Company"))
          : jsonResponse([leverPosting("shared")]);
      }) as typeof fetch,
    });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0]?.duplicate?.memberCount, 2);
    assert.equal(report.rows[0]?.provenance.length, 2);
    assert.equal(report.deduplication.clusteredOpportunities, 1);
    const snapshots = ledger.db.prepare("SELECT COUNT(*) AS count FROM job_snapshots").get() as { count: number };
    assert.equal(snapshots.count, 2, "clustering never deletes or merges immutable source snapshots");
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("CLI accepts only fixed USAJOBS runtime references and never an API-key argv flag", () => {
  const parsed = parseCliArgs([
    "sources", "add", "--workspace", "/tmp/careerops-external", "--usajobs",
    "--api-key-env", "CAREEROPS_USAJOBS_API_KEY", "--email-env", "CAREEROPS_USAJOBS_EMAIL",
  ]);
  assert.equal(parsed.kind, "sources-add");
  if (parsed.kind === "sources-add") {
    assert.equal(parsed.config.kind, "usajobs");
    assert.equal(parsed.config.apiKeyEnv, "CAREEROPS_USAJOBS_API_KEY");
    assert.equal(JSON.stringify(parsed).includes("synthetic-usajobs-key-value"), false);
  }
  assert.throws(
    () => parseCliArgs(["research", "--workspace", "/tmp/careerops-external", "--usajobs", "--api-key", "value"]),
    (error: unknown) => error instanceof CareerOpsError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => parseCliArgs([
      "sources", "add", "--workspace", "/tmp/careerops-external", "--usajobs",
      "--api-key-env", "GITHUB_TOKEN", "--email-env", "CAREEROPS_USAJOBS_EMAIL",
    ]),
    (error: unknown) => error instanceof CareerOpsError && error.code === "SOURCE_CONFIG_INVALID",
  );
});

test("bounded connectors reject oversized source pages and USAJOBS uses one aggregate refresh budget", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const greenhouseConfig = {
      kind: "greenhouse" as const,
      boardToken: "exampleboard",
      includeContent: true as const,
      countryPolicy: "all_locations_verified_us" as const,
    };
    await assert.rejects(
      () => greenhouseConnector.collect(
        { config: greenhouseConfig, fetchedAt: "2025-01-01T00:00:00.000Z" },
        { getJson: async () => ({ jobs: Array.from({ length: 5_001 }, (_, index) => ({ id: index + 1, title: "Bounded" })) }) },
      ),
      (error: unknown) => error instanceof CareerOpsError && error.code === "GREENHOUSE_FETCH_FAILED",
    );

    const leverConfig = {
      kind: "lever" as const,
      site: "example",
      region: "global" as const,
      countryPolicy: "all_locations_verified_us" as const,
    };
    await assert.rejects(
      () => leverConnector.collect(
        { config: leverConfig, fetchedAt: "2025-01-01T00:00:00.000Z" },
        { getJson: async () => Array.from({ length: 101 }, (_, index) => leverPosting(`oversized-${index}`)) },
      ),
      (error: unknown) => error instanceof CareerOpsError && error.code === "LEVER_FETCH_FAILED",
    );

    const context = {
      ...getResearchContext(ledger),
      targetRoles: ["Role One", "Role Two", "Role Three", "Role Four", "Role Five"],
    };
    const aggregateConfig = validateUsaJobsSourceConfig({
      kind: "usajobs",
      credentialMode: "runtime_required",
      apiKeyEnv: "CAREEROPS_USAJOBS_API_KEY",
      userAgentEnv: "CAREEROPS_USAJOBS_EMAIL",
      countryPolicy: "all_locations_verified_us",
      resultsPerPage: 100,
      maxPages: 5,
    });
    const requests: string[] = [];
    const collection = await usaJobsConnector.collect(
      { config: aggregateConfig, researchContext: context, fetchedAt: "2025-01-01T00:00:00.000Z" },
      {
        getJson: async (request) => {
          requests.push(request.url);
          const payload = usaJobsPayload(`USA-AGGREGATE-${requests.length}`) as {
            SearchResult: { UserArea: { NumberOfPages: number } };
          };
          payload.SearchResult.UserArea.NumberOfPages = 9;
          return payload;
        },
      },
    );
    assert.equal(requests.length, 5, "five target roles cannot multiply a five-request source budget");
    assert.equal(collection.requestCount, 5);
    assert.equal(collection.listings.length, 5);

    const oversizedConfig = validateUsaJobsSourceConfig({ ...aggregateConfig, resultsPerPage: 10, maxPages: 1 });
    await assert.rejects(
      () => usaJobsConnector.collect(
        { config: oversizedConfig, researchContext: { ...context, targetRoles: ["Role One"] }, fetchedAt: "2025-01-01T00:00:00.000Z" },
        {
          getJson: async () => {
            const payload = usaJobsPayload() as { SearchResult: { SearchResultItems: unknown[] } };
            payload.SearchResult.SearchResultItems = Array.from({ length: 11 }, (_, index) => (
              usaJobsPayload(`USA-OVERSIZED-${index}`) as { SearchResult: { SearchResultItems: unknown[] } }
            ).SearchResult.SearchResultItems[0] as unknown);
            return payload;
          },
        },
      ),
      (error: unknown) => error instanceof CareerOpsError && error.code === "USAJOBS_FETCH_FAILED",
    );
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("semantic connector config revisions reindex unchanged provider content", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const first = ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: {
        kind: "greenhouse",
        boardToken: "exampleboard",
        includeContent: true,
        countryPolicy: "all_locations_verified_us",
        companyLabel: "Old Company Label",
      },
    });
    const fetchImplementation = (async () => jsonResponse(greenhousePayload("Provider content stays unchanged"))) as typeof fetch;
    const firstReport = await runResearchAll(ledger, { fetchImplementation });
    assert.equal(firstReport.rows[0]?.snapshot.job.company, "Old Company Label");
    ledger.removeSource(first.sourceId);
    ledger.addSource({
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: {
        kind: "greenhouse",
        boardToken: "exampleboard",
        includeContent: true,
        countryPolicy: "all_locations_verified_us",
        companyLabel: "Corrected Company Label",
      },
    });
    const secondReport = await runResearchAll(ledger, { fetchImplementation });
    assert.equal(secondReport.rows[0]?.snapshot.job.company, "Corrected Company Label");
    assert.equal(secondReport.refreshes[0]?.snapshotsCreated, 1);
    assert.equal(secondReport.refreshes[0]?.unchangedListings, 0);
    const snapshots = ledger.db.prepare("SELECT COUNT(*) AS count FROM job_snapshots WHERE source_key = ?").get("greenhouse:exampleboard:42") as { count: number };
    assert.equal(snapshots.count, 2);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});

test("partial Lever inventories warn and failed pagination records actual outbound attempts", async () => {
  const { root, ledger } = await profileLedger();
  try {
    const source = ledger.addSource({
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: { kind: "lever", site: "example", region: "global", countryPolicy: "all_locations_verified_us" },
    });
    const fullPage = (page: number) => Array.from({ length: 100 }, (_, index) => leverPosting(`cap-${page}-${index}`));
    const partial = await runResearchAll(ledger, {
      fetchImplementation: (async (input: string | URL | Request) => {
        const page = Number(new URL(String(input)).searchParams.get("skip")) / 100;
        return jsonResponse(fullPage(page));
      }) as typeof fetch,
    });
    assert.equal(partial.refreshes[0]?.requestCount, 10);
    assert.equal(partial.refreshes[0]?.completeInventory, false);
    assert.ok(partial.warnings.some((warning) => warning.code === "SOURCE_INVENTORY_PARTIAL"));

    ledger.removeSource(source.sourceId);
    const failing = ledger.addSource({
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: { kind: "lever", site: "failing", region: "global", countryPolicy: "all_locations_verified_us" },
    });
    let calls = 0;
    const failed = await runResearchAll(ledger, {
      fetchImplementation: (async () => {
        calls += 1;
        if (calls === 1) return jsonResponse(fullPage(99));
        throw new Error("synthetic pagination failure");
      }) as typeof fetch,
    });
    assert.ok(failed.warnings.some((warning) => warning.sourceId === failing.sourceId && warning.code === "LEVER_FETCH_FAILED"));
    const failureRun = ledger.getRefreshRuns(failing.sourceId, 1)[0];
    assert.equal(failureRun?.status, "failed");
    assert.equal(failureRun?.requestCount, 2);
  } finally {
    ledger.close();
    await removeTemporaryWorkspace(root);
  }
});
