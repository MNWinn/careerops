import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testDirectory = join(root, "dist-test", "test");
const files = (await readdir(testDirectory))
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => join(testDirectory, name));

if (files.length === 0) {
  throw new Error("No compiled test files were found.");
}

const child = spawnSync(process.execPath, [join(root, "scripts", "run-with-sqlite.mjs"), "--test", ...files], {
  stdio: "inherit",
});
if (child.error !== undefined) {
  console.error(child.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = child.status ?? 1;
}
