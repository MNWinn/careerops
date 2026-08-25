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

try {
  const help = run(["--help"]);
  if (!help.includes("careerops setup")) throw new Error("CLI help did not render expected setup usage.");
  run(["setup", "--workspace", workspace, "--profile", profile]);
  const research = run(["research", "--workspace", workspace, "--jobs", jobs, "--json"]);
  if (!research.includes('"score": 100')) throw new Error("fixture research did not produce the expected transparent match.");
  const apply = run(["apply", "Northstar Systems Platform Engineer", "--workspace", workspace, "--json"]);
  if (!apply.includes('"review-required-no-submission"')) throw new Error("fixture apply did not produce a review-only packet.");
  const packetFiles = await readdir(join(workspace, "packets"));
  if (packetFiles.filter((name) => name.endsWith(".md") || name.endsWith(".json")).length < 2) {
    throw new Error("fixture apply did not write both packet formats.");
  }
  await access(join(workspace, "archives", "jobs"));
  console.log(`Fixture verification passed using external workspace: ${workspace}`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
