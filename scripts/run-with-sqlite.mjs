import { spawnSync } from "node:child_process";

const [majorText = "0", minorText = "0"] = process.versions.node.split(".");
const major = Number(majorText);
const minor = Number(minorText);
const needsExperimentalSqliteFlag = (major === 22 && minor < 13) || (major === 23 && minor < 4);
const args = process.argv.slice(2);
const child = spawnSync(process.execPath, [...(needsExperimentalSqliteFlag ? ["--experimental-sqlite"] : []), ...args], {
  stdio: "inherit",
});
if (child.error !== undefined) {
  console.error(child.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = child.status ?? 1;
}
