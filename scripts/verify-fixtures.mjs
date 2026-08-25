import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "dist", "bin.js");
const profile = join(root, "fixtures", "profile.synthetic.json");
const jobs = join(root, "fixtures", "jobs.synthetic.json");
const workspace = await mkdtemp(join(tmpdir(), "careerops-fixture-"));

function run(args) {
  const child = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  if (child.status !== 0) {
    throw new Error(`fixture command failed: careerops ${args.join(" ")}\n${child.stdout}\n${child.stderr}`);
  }
  return child.stdout;
}

function runFailure(args) {
  const child = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  if (child.status === 0) {
    throw new Error(`fixture command unexpectedly succeeded: careerops ${args.join(" ")}`);
  }
  return `${child.stdout}\n${child.stderr}`;
}

try {
  const help = run(["--help"]);
  if (!help.includes("careerops setup")) throw new Error("CLI help did not render expected setup usage.");
  const greenhouseHelp = run(["greenhouse", "--help"]);
  if (!greenhouseHelp.includes("documented public ?questions=true GET")) throw new Error("Greenhouse help did not render the capability boundary.");
  run(["setup", "--workspace", workspace, "--profile", profile]);
  const sourceAdded = run(["sources", "add", "--workspace", workspace, "--greenhouse", "exampleboard", "--label", "Synthetic Board", "--json"]);
  if (!sourceAdded.includes('"configured-no-network-request"')) {
    throw new Error("fixture source configuration did not remain local-only.");
  }
  const preview = run(["research", "--workspace", workspace, "--preview", "--json"]);
  if (!preview.includes('"enabledSources"') || preview.includes("Avery Example")) {
    throw new Error("fixture research preview did not remain source-safe and profile-minimized.");
  }
  const research = run(["research", "--workspace", workspace, "--jobs", jobs, "--json"]);
  if (!research.includes('"score": 100')) throw new Error("fixture research did not produce the expected transparent match.");
  const apply = run(["apply", "Northstar Systems Platform Engineer", "--workspace", workspace, "--json"]);
  if (!apply.includes('"review-required-no-submission"')) throw new Error("fixture apply did not produce a review-only packet.");
  const packetFiles = await readdir(join(workspace, "packets"));
  if (packetFiles.filter((name) => name.endsWith(".md") || name.endsWith(".json")).length < 2) {
    throw new Error("fixture apply did not write both packet formats.");
  }
  await access(join(workspace, "archives", "jobs"));
  const disabledSend = runFailure([
    "greenhouse",
    "send",
    "--workspace",
    workspace,
    "--consent",
    "consent_00000000-0000-0000-0000-000000000000",
    "--execute",
    "--approval",
    "SEND ONE GREENHOUSE APPLICATION consent_00000000-0000-0000-0000-000000000000",
  ]);
  if (!disabledSend.includes("GREENHOUSE_SUBMISSION_DISABLED")) {
    throw new Error("Greenhouse send did not safely refuse without a credentialed POST.");
  }
  console.log(`Fixture verification passed using external workspace: ${workspace}`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
