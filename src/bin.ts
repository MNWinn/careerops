#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function runtimeParts(): { major: number; minor: number } {
  const [major = "0", minor = "0"] = process.versions.node.split(".");
  return { major: Number(major), minor: Number(minor) };
}

function needsExperimentalSqliteFlag(): boolean {
  const { major, minor } = runtimeParts();
  return (major === 22 && minor < 13) || (major === 23 && minor < 4);
}

const runtime = runtimeParts();
if (runtime.major < 22 || (runtime.major === 22 && runtime.minor < 5)) {
  console.error("CareerOps requires Node.js >= 22.5.0 because it uses the built-in node:sqlite ledger.");
  process.exitCode = 1;
} else if (needsExperimentalSqliteFlag()) {
  // node:sqlite required an opt-in flag in the early Node releases we support.
  const child = spawnSync(
    process.execPath,
    ["--experimental-sqlite", fileURLToPath(new URL("./cli.js", import.meta.url)), ...process.argv.slice(2)],
    { stdio: "inherit" },
  );
  if (child.error !== undefined) {
    console.error(`CareerOps could not start Node with node:sqlite: ${child.error.message}`);
    process.exitCode = 1;
  } else {
    process.exitCode = child.status ?? 1;
  }
} else {
  const { main } = await import("./cli.js");
  process.exitCode = await main(process.argv.slice(2));
}
