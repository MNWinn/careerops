import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { runApply } from "./apply.js";
import { errorPayload, isCareerOpsError, CareerOpsError } from "./errors.js";
import { Ledger } from "./ledger.js";
import { applySummary, profileSummary } from "./output.js";
import { renderResearchTable, runResearch } from "./research.js";
import { loadAndValidateProfile } from "./validation.js";
import { assertExternalDataFile, openWorkspace } from "./workspace.js";
import { cleanPlainText } from "./utils.js";

const VERSION = "0.1.0";

type HelpTopic = "global" | "setup" | "research" | "apply";

type Command =
  | { kind: "help"; topic: HelpTopic }
  | { kind: "version" }
  | { kind: "setup"; workspace: string; profilePath: string; json: boolean }
  | { kind: "research"; workspace: string; source: { kind: "jobs-file"; path: string } | { kind: "greenhouse-public-api"; boardToken: string }; json: boolean }
  | { kind: "apply"; workspace: string; inputReference: string; json: boolean };

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value.trim().length === 0) {
    if (name === "workspace") {
      throw new CareerOpsError(
        "EXTERNAL_WORKSPACE_REQUIRED",
        "Operational commands require --workspace <external-path>; CareerOps never writes personal data into a Git work tree.",
      );
    }
    throw new CareerOpsError("INVALID_ARGUMENT", `Missing required --${name} option.`);
  }
  return value;
}

function usage(topic: HelpTopic): string {
  const shared = [
    "CareerOps is a local-first, US-only job-search toolkit.",
    "Every operational command requires --workspace <path> outside every Git work tree.",
    "No telemetry, credentials, browser login automation, CAPTCHA/MFA bypass, or submission is implemented.",
  ];
  if (topic === "setup") {
    return [
      "Usage: careerops setup --workspace <external-path> --profile <profile.json> [--json]",
      "",
      "Validates a local JSON profile and creates an immutable profile version, evidence cards, preferences, and constraints in the external node:sqlite ledger.",
      "Use fixtures/profile.synthetic.json only as a synthetic format example.",
      ...shared,
    ].join("\n");
  }
  if (topic === "research") {
    return [
      "Usage: careerops research --workspace <external-path> (--jobs <jobs.json> | --greenhouse <public-board-token>) [--json]",
      "",
      "Normalizes roles, applies US-only constraints, stores immutable job snapshots and matches, and explains deterministic 0–100 scores.",
      "--greenhouse calls only Greenhouse's public board API. General job-board scraping is not supported.",
      ...shared,
    ].join("\n");
  }
  if (topic === "apply") {
    return [
      "Usage: careerops apply <url-or-name> --workspace <external-path> [--json]",
      "",
      "Resolves one safe public URL or one unambiguous previously researched title/name, then writes a reviewable Markdown + JSON packet and archived snapshot to the external workspace.",
      "A URL with no extractable role detail creates a clearly draft-limited packet; CareerOps does not invent facts or submit anything.",
      "Autofill/submit are intentionally deferred and would require explicit per-application consent if added later.",
      ...shared,
    ].join("\n");
  }
  return [
    "Usage:",
    "  careerops setup --workspace <external-path> --profile <profile.json> [--json]",
    "  careerops research --workspace <external-path> (--jobs <jobs.json> | --greenhouse <public-board-token>) [--json]",
    "  careerops apply <url-or-name> --workspace <external-path> [--json]",
    "",
    "Commands:",
    "  setup       Import a validated profile as an immutable local version.",
    "  research    Match fixture/public-board jobs against the active profile.",
    "  apply       Make a review packet only; never submits an application.",
    "",
    "Run careerops <command> --help for command-specific help.",
    "",
    ...shared,
  ].join("\n");
}

/** Strict, dependency-free CLI parser kept exportable for contract tests. */
export function parseCliArgs(argv: string[]): Command {
  const first = argv[0];
  if (first === undefined || first === "--help" || first === "-h") {
    return { kind: "help", topic: "global" };
  }
  if (first === "--version" || first === "-v") {
    return { kind: "version" };
  }
  if (!["setup", "research", "apply"].includes(first)) {
    throw new CareerOpsError("INVALID_ARGUMENT", `Unknown command: ${first}. Run careerops --help.`);
  }

  const flags = new Map<string, string>();
  const positionals: string[] = [];
  let json = false;
  let help = false;
  const allowedValueFlags = new Set(["workspace", "profile", "jobs", "greenhouse"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token?.startsWith("--")) {
      const name = token.slice(2);
      if (!allowedValueFlags.has(name)) {
        throw new CareerOpsError("INVALID_ARGUMENT", `Unknown option: ${token}.`);
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CareerOpsError("INVALID_ARGUMENT", `Option ${token} requires a value.`);
      }
      if (flags.has(name)) {
        throw new CareerOpsError("INVALID_ARGUMENT", `Option ${token} may be provided only once.`);
      }
      flags.set(name, value);
      index += 1;
      continue;
    }
    if (token?.startsWith("-")) {
      throw new CareerOpsError("INVALID_ARGUMENT", `Unknown option: ${token}.`);
    }
    if (token !== undefined) {
      positionals.push(token);
    }
  }

  if (help) {
    return { kind: "help", topic: first as Exclude<HelpTopic, "global"> };
  }
  const workspace = requireFlag(flags, "workspace");
  if (first === "setup") {
    if (positionals.length > 0 || flags.has("jobs") || flags.has("greenhouse")) {
      throw new CareerOpsError("INVALID_ARGUMENT", "setup accepts only --workspace, --profile, and optional --json.");
    }
    return { kind: "setup", workspace, profilePath: requireFlag(flags, "profile"), json };
  }
  if (first === "research") {
    if (positionals.length > 0 || flags.has("profile")) {
      throw new CareerOpsError("INVALID_ARGUMENT", "research accepts no positional arguments and no --profile option.");
    }
    const jobsPath = flags.get("jobs");
    const boardToken = flags.get("greenhouse");
    if ((jobsPath === undefined && boardToken === undefined) || (jobsPath !== undefined && boardToken !== undefined)) {
      throw new CareerOpsError("INVALID_ARGUMENT", "research requires exactly one source: --jobs <file> or --greenhouse <board-token>.");
    }
    return {
      kind: "research",
      workspace,
      source: jobsPath === undefined ? { kind: "greenhouse-public-api", boardToken: boardToken ?? "" } : { kind: "jobs-file", path: jobsPath },
      json,
    };
  }
  if (flags.has("profile") || flags.has("jobs") || flags.has("greenhouse")) {
    throw new CareerOpsError("INVALID_ARGUMENT", "apply accepts only a URL/name, --workspace, and optional --json.");
  }
  if (positionals.length === 0) {
    throw new CareerOpsError("INVALID_ARGUMENT", "apply requires a job URL or a previously researched job name.");
  }
  return { kind: "apply", workspace, inputReference: positionals.join(" "), json };
}

function printCareerOpsError(error: unknown, json: boolean): void {
  if (json) {
    console.error(JSON.stringify(errorPayload(error), null, 2));
    return;
  }
  if (isCareerOpsError(error)) {
    console.error(`CareerOps ${error.code}: ${cleanPlainText(error.message)}`);
    const issues = error.details.issues;
    if (Array.isArray(issues)) {
      for (const issue of issues) {
        if (issue !== null && typeof issue === "object") {
          const record = issue as Record<string, unknown>;
          if (typeof record.path === "string" && typeof record.message === "string") {
            console.error(`  - ${cleanPlainText(record.path)}: ${cleanPlainText(record.message)}`);
          }
        }
      }
    }
    const renderOptions = (label: string, value: unknown): void => {
      if (!Array.isArray(value)) return;
      console.error(`${label}:`);
      for (const candidate of value) {
        if (candidate !== null && typeof candidate === "object") {
          const record = candidate as Record<string, unknown>;
          console.error(
            `  - ${cleanPlainText(String(record.company ?? "Unknown"))} — ${cleanPlainText(String(record.title ?? "Unknown"))} (${cleanPlainText(String(record.location ?? "unknown location"))})`,
          );
        }
      }
    };
    renderOptions("Candidates", error.details.candidates);
    renderOptions("Suggestions (not selected)", error.details.suggestions);
    return;
  }
  console.error("CareerOps UNEXPECTED_ERROR: CareerOps could not complete that local operation.");
}

export async function main(argv: string[]): Promise<number> {
  const jsonRequested = argv.includes("--json");
  let ledger: Ledger | undefined;
  try {
    const command = parseCliArgs(argv);
    if (command.kind === "help") {
      console.log(usage(command.topic));
      return 0;
    }
    if (command.kind === "version") {
      console.log(VERSION);
      return 0;
    }

    if (command.kind === "setup") {
      // Validate before opening the workspace so malformed profile JSON is never persisted.
      const profilePath = await assertExternalDataFile(command.profilePath, "--profile");
      const profile = await loadAndValidateProfile(profilePath);
      const workspace = await openWorkspace(command.workspace);
      ledger = new Ledger(workspace.databasePath);
      const version = ledger.createProfileVersion(profile, resolve(profilePath));
      if (command.json) {
        console.log(
          JSON.stringify(
            {
              status: "ok",
              workspace: workspace.root,
              profileVersion: {
                id: version.id,
                fingerprint: version.fingerprint,
                createdAt: version.createdAt,
              },
              summary: {
                targetRoles: version.profile.target.roles,
                evidenceCards: version.profile.evidence.length,
                usOnly: version.profile.constraints.usOnly,
              },
            },
            null,
            2,
          ),
        );
      } else {
        console.log(profileSummary(version, workspace.root));
      }
      return 0;
    }

    const researchSource = command.kind === "research" && command.source.kind === "jobs-file"
      ? { kind: "jobs-file" as const, path: await assertExternalDataFile(command.source.path, "--jobs") }
      : command.kind === "research"
        ? command.source
        : undefined;
    const workspace = await openWorkspace(command.workspace);
    ledger = new Ledger(workspace.databasePath);
    if (command.kind === "research") {
      const report = await runResearch(ledger, researchSource ?? command.source);
      console.log(command.json ? JSON.stringify(report, null, 2) : renderResearchTable(report));
      return 0;
    }

    const result = await runApply(ledger, workspace, command.inputReference);
    if (command.json) {
      console.log(
        JSON.stringify(
          {
            status: "review-required-no-submission",
            resolvedFrom: result.resolvedFrom,
            packet: result.packet,
            markdownPath: result.markdownPath,
            jsonPath: result.jsonPath,
            archivePath: result.archivePath,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(applySummary(result));
    }
    return 0;
  } catch (error) {
    printCareerOpsError(error, jsonRequested);
    return 1;
  } finally {
    ledger?.close();
  }
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
