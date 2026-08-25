import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import { Ledger } from "../src/ledger.js";
import { removeTemporaryWorkspace, projectRoot, temporaryWorkspace } from "./helpers.js";

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(process.execPath, [join(projectRoot, "dist", "bin.js"), ...args], {
    encoding: "utf8",
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

test("CLI contract keeps PII workspace external and creates review-only artifacts", async () => {
  const workspace = await temporaryWorkspace();
  const profile = join(projectRoot, "fixtures", "profile.synthetic.json");
  const jobs = join(projectRoot, "fixtures", "jobs.synthetic.json");
  try {
    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /careerops setup/u);

    const missingWorkspace = runCli(["setup", "--profile", profile]);
    assert.equal(missingWorkspace.status, 1);
    assert.match(missingWorkspace.stderr, /EXTERNAL_WORKSPACE_REQUIRED/u);

    const insideCheckout = runCli(["setup", "--workspace", projectRoot, "--profile", profile]);
    assert.equal(insideCheckout.status, 1);
    assert.match(insideCheckout.stderr, /EXTERNAL_WORKSPACE_REQUIRED/u);

    const profileInsideCheckout = runCli(["setup", "--workspace", workspace, "--profile", join(projectRoot, "README.md")]);
    assert.equal(profileInsideCheckout.status, 1);
    assert.match(profileInsideCheckout.stderr, /EXTERNAL_DATA_PATH_REQUIRED/u);

    const setup = runCli(["setup", "--workspace", workspace, "--profile", profile, "--json"]);
    assert.equal(setup.status, 0, setup.stderr);
    const setupPayload = JSON.parse(setup.stdout) as { profileVersion: { id: string } };
    assert.match(setupPayload.profileVersion.id, /^profile_/u);

    const context = runCli(["research", "--workspace", workspace, "--context", "--json"]);
    assert.equal(context.status, 0, context.stderr);
    assert.doesNotMatch(context.stdout, /Avery Example|avery\.example@example\.test|Synthetic portfolio case study/u);
    assert.match(context.stdout, /Platform Engineer/u);

    const addedSource = runCli(["sources", "add", "--workspace", workspace, "--greenhouse", "exampleboard", "--label", "Example Board", "--json"]);
    assert.equal(addedSource.status, 0, addedSource.stderr);
    const addedPayload = JSON.parse(addedSource.stdout) as { sourceId: string; status: string };
    assert.match(addedPayload.sourceId, /^source_/u);
    assert.equal(addedPayload.status, "configured-no-network-request");
    const sources = runCli(["sources", "list", "--workspace", workspace, "--json"]);
    assert.equal(sources.status, 0, sources.stderr);
    assert.match(sources.stdout, /greenhouse\.public-board\.v1/u);
    const preview = runCli(["research", "--workspace", workspace, "--preview", "--json"]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /enabledSources/u);
    assert.doesNotMatch(preview.stdout, /Avery Example|avery\.example@example\.test|Synthetic portfolio case study/u);

    const research = runCli(["research", "--workspace", workspace, "--jobs", jobs, "--json"]);
    assert.equal(research.status, 0, research.stderr);
    const researchPayload = JSON.parse(research.stdout) as { rows: Array<{ match: { score: number } }> };
    assert.equal(researchPayload.rows[0]?.match.score, 100);

    const ambiguous = runCli(["apply", "Platform Engineer", "--workspace", workspace, "--json"]);
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /AMBIGUOUS_JOB/u);

    const fuzzy = runCli(["apply", "Engineer", "--workspace", workspace, "--json"]);
    assert.equal(fuzzy.status, 1);
    assert.match(fuzzy.stderr, /JOB_NOT_FOUND/u);
    assert.match(fuzzy.stderr, /suggestions/u);

    const apply = runCli(["apply", "Northstar Systems Platform Engineer", "--workspace", workspace, "--json"]);
    assert.equal(apply.status, 0, apply.stderr);
    const packetPayload = JSON.parse(apply.stdout) as {
      packet: { status: string; safety: { submitted: boolean }; draftLimited: boolean };
      markdownPath: string;
      jsonPath: string;
      archivePath: string;
    };
    assert.equal(packetPayload.packet.status, "review-required-no-submission");
    assert.equal(packetPayload.packet.safety.submitted, false);
    assert.equal(packetPayload.packet.draftLimited, false);
    await Promise.all([access(packetPayload.markdownPath), access(packetPayload.jsonPath), access(packetPayload.archivePath)]);
    const markdown = await readFile(packetPayload.markdownPath, "utf8");
    assert.match(markdown, /no application was sent/iu);
    assert.match(markdown, /explicit per-application consent/iu);

    const ledger = new Ledger(join(workspace, "careerops.sqlite"));
    try {
      const eventTypes = ledger.getAuditEvents().map((event) => event.eventType);
      assert.ok(eventTypes.includes("profile.imported"));
      assert.ok(eventTypes.includes("research.completed"));
      assert.ok(eventTypes.includes("application.packet_created"));
    } finally {
      ledger.close();
    }
  } finally {
    await removeTemporaryWorkspace(workspace);
  }
});
