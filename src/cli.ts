import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { runApply } from "./apply.js";
import type { ApplySelector } from "./apply.js";
import { errorPayload, isCareerOpsError, CareerOpsError } from "./errors.js";
import {
  createGreenhouseConsent,
  greenhouseAttemptStatus,
  greenhouseConsentStatus,
  greenhouseSendStatement,
  inspectGreenhouseForm,
  prepareGreenhouseManifest,
  sendGreenhouseApplication,
} from "./greenhouse-submission.js";
import { validateGreenhouseBoardToken, validateGreenhouseJobId } from "./jobs.js";
import { validateLeverSite } from "./connectors/lever.js";
import { validateUsaJobsApiKeyEnvironmentName, validateUsaJobsEmailEnvironmentName } from "./connectors/usajobs.js";
import type { ConnectorId, ConnectorMode, PersistedConnectorConfig } from "./connectors/types.js";
import { listConnectorManifests } from "./connectors/registry.js";
import { Ledger } from "./ledger.js";
import { applySummary, profileSummary } from "./output.js";
import { getResearchContext, getResearchPreview, renderResearchTable, runResearch, runResearchAll } from "./research.js";
import type { ResearchSource } from "./research.js";
import { loadAndValidateProfile } from "./validation.js";
import { assertExternalDataFile, openWorkspace } from "./workspace.js";
import { cleanPlainText } from "./utils.js";
import { sourceConfigSummary } from "./sources.js";

const VERSION = "0.1.0";

type HelpTopic = "global" | "setup" | "research" | "sources" | "apply" | "greenhouse";

type GreenhouseCommand =
  | { kind: "greenhouse-inspect"; workspace: string; packetId: string; json: boolean }
  | { kind: "greenhouse-prepare"; workspace: string; formSnapshotId: string; dataPath: string; json: boolean }
  | { kind: "greenhouse-consent"; workspace: string; manifestId: string; expiresIn: string; approvalStatement: string; json: boolean }
  | { kind: "greenhouse-status"; workspace: string; selector: { kind: "consent"; id: string } | { kind: "attempt"; id: string }; json: boolean }
  | { kind: "greenhouse-send"; workspace: string; consentId: string; approvalStatement: string; execute: true; json: boolean };

type SourcesCommand =
  | { kind: "sources-list"; workspace: string; json: boolean }
  | { kind: "sources-available"; workspace: string; json: boolean }
  | { kind: "sources-add"; workspace: string; connectorId: ConnectorId; mode: ConnectorMode; label?: string; config: PersistedConnectorConfig; json: boolean }
  | { kind: "sources-disable"; workspace: string; sourceId: string; json: boolean }
  | { kind: "sources-enable"; workspace: string; sourceId: string; json: boolean }
  | { kind: "sources-remove"; workspace: string; sourceId: string; json: boolean };

type ResearchCommand =
  | { kind: "research"; workspace: string; mode: "source"; source: ResearchSource; json: boolean }
  | { kind: "research"; workspace: string; mode: "all"; json: boolean }
  | { kind: "research"; workspace: string; mode: "context"; json: boolean }
  | { kind: "research"; workspace: string; mode: "preview"; json: boolean };

type Command =
  | { kind: "help"; topic: HelpTopic }
  | { kind: "version" }
  | { kind: "setup"; workspace: string; profilePath: string; json: boolean }
  | ResearchCommand
  | SourcesCommand
  | { kind: "apply"; workspace: string; selector: ApplySelector; json: boolean }
  | GreenhouseCommand;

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

function onlyFlags(flags: Map<string, string>, booleans: Set<string>, allowed: string[], subject: string): void {
  const allowedSet = new Set(allowed);
  if ([...flags.keys()].some((name) => !allowedSet.has(name)) || [...booleans].some((name) => !allowedSet.has(name))) {
    throw new CareerOpsError("INVALID_ARGUMENT", `${subject} received an option that is not supported for this subcommand.`);
  }
}

function usage(topic: HelpTopic): string {
  const shared = [
    "CareerOps is a local-first, US-only job-search toolkit.",
    "Every operational command requires --workspace <path> outside every Git work tree.",
    "No telemetry, employer-credential collection, browser login automation, CAPTCHA/MFA bypass, or private provider endpoint is used.",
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
      "Usage:",
      "  careerops research --workspace <external-path> (--jobs <jobs.json> | --greenhouse <public-board-token> | --lever <public-site> [--lever-region global|eu]) [--json]",
      "  careerops research --workspace <external-path> --usajobs --api-key-env <ENV_NAME> --email-env <ENV_NAME> [--results-per-page <1-500>] [--max-pages <1-10>] [--json]",
      "  careerops research --workspace <external-path> --all [--json]",
      "  careerops research --workspace <external-path> --context [--json]",
      "  careerops research --workspace <external-path> --preview [--json]",
      "",
      "Normalizes reviewed public listings, applies deterministic local US-only matching, stores immutable snapshots/refresh provenance, and explains deterministic 0–100 scores.",
      "--all refreshes enabled configured sources independently. A source failure is reported safely and does not erase successful sources or mark listings closed.",
      "--context is read-only and shows only target roles, skills/preferences, and US constraints; it excludes name, email, experience prose, evidence, answers, attachments, and source paths.",
      "--preview is local-only and combines that minimized context with enabled source selection and USAJOBS role/US query-plan preview before a refresh.",
      "--greenhouse and --lever use only documented public company-board APIs. --usajobs uses the official Search API with only CAREEROPS_USAJOBS_API_KEY and CAREEROPS_USAJOBS_EMAIL runtime references; no API key/email value or arbitrary env name is accepted on argv or stored.",
      "General web crawling, protected-site scraping, credentials, cookies, browser automation, and arbitrary endpoints are not supported.",
      ...shared,
    ].join("\n");
  }
  if (topic === "sources") {
    return [
      "Usage:",
      "  careerops sources available --workspace <external-path> [--json]",
      "  careerops sources list --workspace <external-path> [--json]",
      "  careerops sources add --workspace <external-path> --greenhouse <public-board-token> [--label <plain-text>] [--json]",
      "  careerops sources add --workspace <external-path> --lever <public-site> [--lever-region global|eu] [--label <plain-text>] [--json]",
      "  careerops sources add --workspace <external-path> --usajobs --api-key-env <ENV_NAME> --email-env <ENV_NAME> [--results-per-page <1-500>] [--max-pages <1-10>] [--json]",
      "  careerops sources (disable|enable|remove) --workspace <external-path> --source <source-id> [--json]",
      "",
      "Adding a source is local-only: CareerOps stores a versioned typed public identifier/configuration in the external SQLite workspace but makes no request. Remove is an immutable local deactivation, not history deletion.",
      "For USAJOBS, set values in your own shell and pass only the fixed CAREEROPS_USAJOBS_API_KEY and CAREEROPS_USAJOBS_EMAIL names. Values are never printed, persisted, audited, put in URLs, or accepted as flags; --max-pages is source-wide rather than per target role.",
      ...shared,
    ].join("\n");
  }
  if (topic === "apply") {
    return [
      "Usage: careerops apply <url-or-name> --workspace <external-path> [--json]",
      "       careerops apply --greenhouse <public-board-token> --job-id <job-post-id> --workspace <external-path> [--json]",
      "",
      "Resolves one safe public URL, one unambiguous previously researched title/name, or an already-researched Greenhouse source key, then writes a reviewable Markdown + JSON packet and archived snapshot to the external workspace.",
      "The Greenhouse selector never fetches. Run research --greenhouse first.",
      "A URL with no extractable role detail creates a clearly draft-limited packet; CareerOps does not invent facts or submit anything.",
      ...shared,
    ].join("\n");
  }
  if (topic === "greenhouse") {
    return [
      "Usage:",
      "  careerops greenhouse inspect --workspace <external-path> --packet <packet-id> [--json]",
      "  careerops greenhouse prepare --workspace <external-path> --form <form-id> --data <external-application-data.json> [--json]",
      "  careerops greenhouse consent --workspace <external-path> --manifest <manifest-id> --expires-in 10m --approval \"I APPROVE ONE GREENHOUSE APPLICATION FOR <manifest-id>\" [--json]",
      "  careerops greenhouse status --workspace <external-path> (--consent <consent-id> | --attempt <attempt-id>) [--json]",
      "  careerops greenhouse send --workspace <external-path> --consent <consent-id> --execute --approval \"SEND ONE GREENHOUSE APPLICATION <consent-id>\" [--json]",
      "",
      "inspect calls only Greenhouse's documented public ?questions=true GET, rejects redirects/non-JSON/oversized replies, and writes a private, ledger-bound form snapshot. prepare validates and freezes non-sensitive local data outside Git. consent creates a signed, short-lived local review artifact.",
      "Greenhouse's documented POST requires an employer-owned Job Board API key. CareerOps deliberately does not accept credentials, so send always refuses before reading private data or making a POST. Use the employer's official application flow for manual handoff.",
      ...shared,
    ].join("\n");
  }
  return [
    "Usage:",
    "  careerops setup --workspace <external-path> --profile <profile.json> [--json]",
    "  careerops research --workspace <external-path> (--jobs <jobs.json> | --greenhouse <public-board-token> | --lever <public-site> | --usajobs | --all | --context | --preview) [--json]",
    "  careerops sources <available|list|add|disable|enable|remove> --workspace <external-path> ... [--json]",
    "  careerops apply <url-or-name> --workspace <external-path> [--json]",
    "  careerops apply --greenhouse <public-board-token> --job-id <job-post-id> --workspace <external-path> [--json]",
    "  careerops greenhouse <inspect|prepare|consent|status|send> --workspace <external-path> ... [--json]",
    "",
    "Commands:",
    "  setup       Import a validated profile as an immutable local version.",
    "  research    Match local/reviewed public listings against the active profile; --all refreshes enabled sources.",
    "  sources     Add/list/disable/remove reviewed local source configurations; adding never fetches.",
    "  apply       Make a review packet only; never submits an application.",
    "  greenhouse  Inspect public form schemas and create local-only, consent-bound manifests; direct Greenhouse POST is unavailable without employer credentials.",
    "",
    "Run careerops <command> --help for command-specific help.",
    "",
    ...shared,
  ].join("\n");
}

/** Strict, dependency-free CLI parser kept exportable for contract tests. */
function boundedCliInteger(value: string, label: string, maximum: number): number {
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new CareerOpsError("INVALID_ARGUMENT", `${label} must be a positive integer.`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum) {
    throw new CareerOpsError("INVALID_ARGUMENT", `${label} must be at most ${maximum}.`);
  }
  return number;
}

function sourceSelection(
  flags: Map<string, string>,
  booleans: Set<string>,
  subject: "research" | "sources add",
): { connectorId: ConnectorId; mode: ConnectorMode; config: PersistedConnectorConfig; source: ResearchSource } {
  const greenhouse = flags.get("greenhouse");
  const lever = flags.get("lever");
  const usaJobs = booleans.has("usajobs");
  const choices = [greenhouse !== undefined, lever !== undefined, usaJobs].filter(Boolean).length;
  if (choices !== 1) {
    throw new CareerOpsError("INVALID_ARGUMENT", `${subject} requires exactly one reviewed source: --greenhouse, --lever, or --usajobs.`);
  }
  if (greenhouse !== undefined) {
    if (flags.has("lever-region") || flags.has("api-key-env") || flags.has("email-env") || flags.has("results-per-page") || flags.has("max-pages")) {
      throw new CareerOpsError("INVALID_ARGUMENT", "Greenhouse source selection does not accept Lever or USAJOBS options.");
    }
    const boardToken = validateGreenhouseBoardToken(greenhouse);
    return {
      connectorId: "greenhouse.public-board.v1",
      mode: "monitor",
      config: { kind: "greenhouse", boardToken, includeContent: true, countryPolicy: "all_locations_verified_us" },
      source: { kind: "greenhouse-public-api", boardToken },
    };
  }
  if (lever !== undefined) {
    if (flags.has("api-key-env") || flags.has("email-env") || flags.has("results-per-page") || flags.has("max-pages")) {
      throw new CareerOpsError("INVALID_ARGUMENT", "Lever source selection does not accept USAJOBS options.");
    }
    const site = validateLeverSite(lever);
    const region = flags.get("lever-region") ?? "global";
    if (region !== "global" && region !== "eu") {
      throw new CareerOpsError("INVALID_ARGUMENT", "--lever-region must be global or eu.");
    }
    return {
      connectorId: "lever.public-postings.v1",
      mode: "monitor",
      config: { kind: "lever", site, region, countryPolicy: "all_locations_verified_us" },
      source: { kind: "lever-public-api", site, region },
    };
  }
  if (flags.has("lever-region")) {
    throw new CareerOpsError("INVALID_ARGUMENT", "USAJOBS source selection does not accept --lever-region.");
  }
  const apiKeyEnv = validateUsaJobsApiKeyEnvironmentName(requireFlag(flags, "api-key-env"));
  const userAgentEnv = validateUsaJobsEmailEnvironmentName(requireFlag(flags, "email-env"));
  const resultsPerPage = flags.has("results-per-page")
    ? boundedCliInteger(requireFlag(flags, "results-per-page"), "--results-per-page", 500)
    : 50;
  const maxPages = flags.has("max-pages")
    ? boundedCliInteger(requireFlag(flags, "max-pages"), "--max-pages", 10)
    : 3;
  if (resultsPerPage * maxPages > 500) {
    throw new CareerOpsError("INVALID_ARGUMENT", "USAJOBS --results-per-page times source-wide --max-pages may not exceed 500 per refresh.");
  }
  return {
    connectorId: "usajobs.public-search.v1",
    mode: "discover",
    config: {
      kind: "usajobs",
      credentialMode: "runtime_required",
      apiKeyEnv,
      userAgentEnv,
      countryPolicy: "all_locations_verified_us",
      resultsPerPage,
      maxPages,
    },
    source: { kind: "usajobs-public-api", apiKeyEnv, userAgentEnv, resultsPerPage, maxPages },
  };
}

export function parseCliArgs(argv: string[]): Command {
  const first = argv[0];
  if (first === undefined || first === "--help" || first === "-h") return { kind: "help", topic: "global" };
  if (first === "--version" || first === "-v") return { kind: "version" };
  if (!["setup", "research", "sources", "apply", "greenhouse"].includes(first)) {
    throw new CareerOpsError("INVALID_ARGUMENT", `Unknown command: ${first}. Run careerops --help.`);
  }

  let greenhouseAction: string | undefined;
  let sourcesAction: string | undefined;
  let startIndex = 1;
  if (first === "greenhouse") {
    const possibleAction = argv[1];
    if (possibleAction === "--help" || possibleAction === "-h" || possibleAction === undefined) {
      return { kind: "help", topic: "greenhouse" };
    }
    if (!["inspect", "prepare", "consent", "status", "send"].includes(possibleAction)) {
      throw new CareerOpsError("INVALID_ARGUMENT", "greenhouse requires one subcommand: inspect, prepare, consent, status, or send.");
    }
    greenhouseAction = possibleAction;
    startIndex = 2;
  }
  if (first === "sources") {
    const possibleAction = argv[1];
    if (possibleAction === "--help" || possibleAction === "-h" || possibleAction === undefined) {
      return { kind: "help", topic: "sources" };
    }
    if (!["available", "list", "add", "disable", "enable", "remove"].includes(possibleAction)) {
      throw new CareerOpsError("INVALID_ARGUMENT", "sources requires one subcommand: available, list, add, disable, enable, or remove.");
    }
    sourcesAction = possibleAction;
    startIndex = 2;
  }

  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];
  let json = false;
  let help = false;
  const allowedValueFlags = new Set([
    "workspace", "profile", "jobs", "greenhouse", "lever", "lever-region", "api-key-env", "email-env", "results-per-page", "max-pages", "label", "source",
    "job-id", "packet", "form", "data", "manifest", "expires-in", "approval", "consent", "attempt",
  ]);
  const allowedBooleanFlags = new Set(["execute", "all", "context", "preview", "usajobs"]);
  for (let index = startIndex; index < argv.length; index += 1) {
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
      if (allowedBooleanFlags.has(name)) {
        if (booleans.has(name)) throw new CareerOpsError("INVALID_ARGUMENT", `Option ${token} may be provided only once.`);
        booleans.add(name);
        continue;
      }
      if (!allowedValueFlags.has(name)) throw new CareerOpsError("INVALID_ARGUMENT", `Unknown option: ${token}.`);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new CareerOpsError("INVALID_ARGUMENT", `Option ${token} requires a value.`);
      }
      if (flags.has(name)) throw new CareerOpsError("INVALID_ARGUMENT", `Option ${token} may be provided only once.`);
      flags.set(name, value);
      index += 1;
      continue;
    }
    if (token?.startsWith("-")) throw new CareerOpsError("INVALID_ARGUMENT", `Unknown option: ${token}.`);
    if (token !== undefined) positionals.push(token);
  }

  if (help) return { kind: "help", topic: first as HelpTopic };
  const workspace = requireFlag(flags, "workspace");
  if (first === "setup") {
    onlyFlags(flags, booleans, ["workspace", "profile"], "setup");
    if (positionals.length > 0) throw new CareerOpsError("INVALID_ARGUMENT", "setup accepts only --workspace, --profile, and optional --json.");
    return { kind: "setup", workspace, profilePath: requireFlag(flags, "profile"), json };
  }
  if (first === "research") {
    onlyFlags(flags, booleans, ["workspace", "jobs", "greenhouse", "lever", "lever-region", "api-key-env", "email-env", "results-per-page", "max-pages", "all", "context", "preview", "usajobs"], "research");
    if (positionals.length > 0) throw new CareerOpsError("INVALID_ARGUMENT", "research accepts no positional arguments.");
    const jobsPath = flags.get("jobs");
    const selected = [jobsPath !== undefined, flags.has("greenhouse"), flags.has("lever"), booleans.has("usajobs"), booleans.has("all"), booleans.has("context"), booleans.has("preview")].filter(Boolean).length;
    if (selected !== 1) {
      throw new CareerOpsError("INVALID_ARGUMENT", "research requires exactly one source/mode: --jobs, --greenhouse, --lever, --usajobs, --all, --context, or --preview.");
    }
    if (booleans.has("all")) {
      if (flags.size !== 1 || !flags.has("workspace")) throw new CareerOpsError("INVALID_ARGUMENT", "research --all accepts only --workspace and optional --json.");
      return { kind: "research", workspace, mode: "all", json };
    }
    if (booleans.has("context")) {
      if (flags.size !== 1 || !flags.has("workspace")) throw new CareerOpsError("INVALID_ARGUMENT", "research --context accepts only --workspace and optional --json.");
      return { kind: "research", workspace, mode: "context", json };
    }
    if (booleans.has("preview")) {
      if (flags.size !== 1 || !flags.has("workspace")) throw new CareerOpsError("INVALID_ARGUMENT", "research --preview accepts only --workspace and optional --json.");
      return { kind: "research", workspace, mode: "preview", json };
    }
    if (jobsPath !== undefined) {
      if (flags.size !== 2 || booleans.size !== 0) {
        throw new CareerOpsError("INVALID_ARGUMENT", "research --jobs accepts only --workspace, --jobs, and optional --json.");
      }
      return { kind: "research", workspace, mode: "source", source: { kind: "jobs-file", path: jobsPath }, json };
    }
    const selectedSource = sourceSelection(flags, booleans, "research");
    return { kind: "research", workspace, mode: "source", source: selectedSource.source, json };
  }
  if (first === "sources") {
    if (positionals.length > 0) throw new CareerOpsError("INVALID_ARGUMENT", "sources subcommands accept only documented options.");
    if (sourcesAction === "available") {
      onlyFlags(flags, booleans, ["workspace"], "sources available");
      return { kind: "sources-available", workspace, json };
    }
    if (sourcesAction === "list") {
      onlyFlags(flags, booleans, ["workspace"], "sources list");
      return { kind: "sources-list", workspace, json };
    }
    if (sourcesAction === "add") {
      onlyFlags(flags, booleans, ["workspace", "greenhouse", "lever", "lever-region", "api-key-env", "email-env", "results-per-page", "max-pages", "label", "usajobs"], "sources add");
      const selected = sourceSelection(flags, booleans, "sources add");
      const label = flags.get("label");
      // A board label is also the best available company display label unless
      // a future reviewed connector exposes an authoritative company field.
      const config: PersistedConnectorConfig = label !== undefined && selected.config.kind === "greenhouse"
        ? { ...selected.config, companyLabel: label }
        : label !== undefined && selected.config.kind === "lever"
          ? { ...selected.config, companyLabel: label }
          : selected.config;
      return {
        kind: "sources-add",
        workspace,
        connectorId: selected.connectorId,
        mode: selected.mode,
        ...(label === undefined ? {} : { label }),
        config,
        json,
      };
    }
    const kind = sourcesAction === "disable" ? "sources-disable" : sourcesAction === "enable" ? "sources-enable" : "sources-remove";
    onlyFlags(flags, booleans, ["workspace", "source"], `sources ${sourcesAction}`);
    return { kind, workspace, sourceId: requireFlag(flags, "source"), json };
  }
  if (first === "apply") {
    onlyFlags(flags, booleans, ["workspace", "greenhouse", "job-id"], "apply");
    const boardToken = flags.get("greenhouse");
    const jobId = flags.get("job-id");
    if (boardToken !== undefined || jobId !== undefined) {
      if (boardToken === undefined || jobId === undefined || positionals.length > 0) {
        throw new CareerOpsError("INVALID_ARGUMENT", "apply --greenhouse requires --job-id and accepts no URL/name positional argument.");
      }
      return {
        kind: "apply",
        workspace,
        selector: { kind: "greenhouse-snapshot", boardToken: validateGreenhouseBoardToken(boardToken), jobId: validateGreenhouseJobId(jobId) },
        json,
      };
    }
    if (positionals.length === 0) throw new CareerOpsError("INVALID_ARGUMENT", "apply requires a job URL or a previously researched job name.");
    return { kind: "apply", workspace, selector: { kind: "reference", inputReference: positionals.join(" ") }, json };
  }

  if (positionals.length > 0) throw new CareerOpsError("INVALID_ARGUMENT", "greenhouse subcommands accept only documented options.");
  if (greenhouseAction === "inspect") {
    onlyFlags(flags, booleans, ["workspace", "packet"], "greenhouse inspect");
    return { kind: "greenhouse-inspect", workspace, packetId: requireFlag(flags, "packet"), json };
  }
  if (greenhouseAction === "prepare") {
    onlyFlags(flags, booleans, ["workspace", "form", "data"], "greenhouse prepare");
    return { kind: "greenhouse-prepare", workspace, formSnapshotId: requireFlag(flags, "form"), dataPath: requireFlag(flags, "data"), json };
  }
  if (greenhouseAction === "consent") {
    onlyFlags(flags, booleans, ["workspace", "manifest", "expires-in", "approval"], "greenhouse consent");
    return {
      kind: "greenhouse-consent",
      workspace,
      manifestId: requireFlag(flags, "manifest"),
      expiresIn: requireFlag(flags, "expires-in"),
      approvalStatement: requireFlag(flags, "approval"),
      json,
    };
  }
  if (greenhouseAction === "status") {
    onlyFlags(flags, booleans, ["workspace", "consent", "attempt"], "greenhouse status");
    const consentId = flags.get("consent");
    const attemptId = flags.get("attempt");
    if ((consentId === undefined && attemptId === undefined) || (consentId !== undefined && attemptId !== undefined)) {
      throw new CareerOpsError("INVALID_ARGUMENT", "greenhouse status requires exactly one of --consent or --attempt.");
    }
    return {
      kind: "greenhouse-status",
      workspace,
      selector: consentId === undefined ? { kind: "attempt", id: attemptId ?? "" } : { kind: "consent", id: consentId },
      json,
    };
  }
  if (greenhouseAction === "send") {
    onlyFlags(flags, booleans, ["workspace", "consent", "approval", "execute"], "greenhouse send");
    if (!booleans.has("execute")) {
      throw new CareerOpsError("INVALID_ARGUMENT", "greenhouse send requires the explicit --execute flag; no POST is attempted without it.");
    }
    const consentId = requireFlag(flags, "consent");
    const approvalStatement = requireFlag(flags, "approval");
    if (approvalStatement !== greenhouseSendStatement(consentId)) {
      throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "The final send approval statement does not exactly approve this one consent.");
    }
    return {
      kind: "greenhouse-send",
      workspace,
      consentId,
      approvalStatement,
      execute: true,
      json,
    };
  }
  throw new CareerOpsError("INVALID_ARGUMENT", "greenhouse requires a supported subcommand.");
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

function output(command: { json: boolean }, value: unknown, lines: string[]): void {
  console.log(command.json ? JSON.stringify(value, null, 2) : lines.join("\n"));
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
        console.log(JSON.stringify({
          status: "ok",
          workspace: workspace.root,
          profileVersion: { id: version.id, fingerprint: version.fingerprint, createdAt: version.createdAt },
          summary: { targetRoles: version.profile.target.roles, evidenceCards: version.profile.evidence.length, usOnly: version.profile.constraints.usOnly },
        }, null, 2));
      } else {
        console.log(profileSummary(version, workspace.root));
      }
      return 0;
    }

    let researchSource: ResearchSource | undefined;
    if (command.kind === "research" && command.mode === "source") {
      researchSource = command.source.kind === "jobs-file"
        ? { kind: "jobs-file", path: await assertExternalDataFile(command.source.path, "--jobs") }
        : command.source;
    }
    const workspace = await openWorkspace(command.workspace);
    ledger = new Ledger(workspace.databasePath);
    if (command.kind === "research") {
      if (command.mode === "context") {
        const context = getResearchContext(ledger);
        output(command, context, [
          "CareerOps research context (read-only, local-only)",
          `Profile version: ${context.profileVersionId}`,
          `Target roles: ${context.targetRoles.join(", ")}`,
          `Skills: ${context.skills.join(", ") || "none"}`,
          `Target locations: ${context.targetLocations.join(", ") || "not constrained"}`,
          `US-only: yes; allowed states: ${context.allowedStates.join(", ") || "all US states"}`,
          `Preferences: remote ${context.remotePreference}; employment ${context.employmentTypes.join(", ") || "not constrained"}`,
          "Identity, email, experience prose, evidence cards, answers, attachments, and source paths are intentionally excluded.",
        ]);
        return 0;
      }
      if (command.mode === "preview") {
        const preview = getResearchPreview(ledger);
        output(command, preview, [
          "CareerOps source refresh preview (local-only; no network request)",
          `Enabled sources: ${preview.enabledSources.length}`,
          ...preview.enabledSources.map((source) => `${source.sourceId} — ${source.label}; ${source.connectorId}; ${source.mode}`),
          ...preview.usaJobsPlans.map((plan) => `USAJOBS ${plan.sourceId}: ${plan.queryPlan.queries.map((query) => query.positionTitle).join("; ")} (US-only)`),
          "Review this plan and obtain user confirmation before running research --all.",
        ]);
        return 0;
      }
      const report = command.mode === "all"
        ? await runResearchAll(ledger)
        : await runResearch(ledger, researchSource ?? command.source);
      console.log(command.json ? JSON.stringify(report, null, 2) : renderResearchTable(report));
      return 0;
    }
    if (command.kind === "sources-available") {
      const connectors = listConnectorManifests();
      output(command, { connectors }, [
        "CareerOps reviewed built-in connectors (local metadata; no network request)",
        ...connectors.map((connector) => `${connector.id} — ${connector.displayName}; modes ${connector.modes.join(", ")}; auth ${connector.auth}; ${connector.documentationUrl}`),
        "Configuration cannot load npm packages, scripts, URL templates, custom headers, cookies, proxies, or arbitrary endpoints.",
      ]);
      return 0;
    }
    if (command.kind === "sources-list") {
      const sources = ledger.listSources(true).map((source) => ({
        sourceId: source.sourceId,
        sourceConfigVersionId: source.versionId,
        connectorId: source.connectorId,
        connectorVersion: source.connectorVersion,
        mode: source.mode,
        label: source.label,
        state: source.state,
        createdAt: source.createdAt,
        config: sourceConfigSummary(source.config),
      }));
      output(command, { sources }, [
        "CareerOps configured sources (local-only)",
        ...(sources.length === 0 ? ["No configured sources. Run `careerops sources available`, then `careerops sources add ...`."] : sources.map((source) => `${source.sourceId} — ${source.label}; ${source.connectorId}; ${source.mode}; ${source.state}`)),
      ]);
      return 0;
    }
    if (command.kind === "sources-add") {
      const source = ledger.addSource({
        connectorId: command.connectorId,
        mode: command.mode,
        ...(command.label === undefined ? {} : { label: command.label }),
        config: command.config,
      });
      const value = {
        status: "configured-no-network-request",
        sourceId: source.sourceId,
        sourceConfigVersionId: source.versionId,
        connectorId: source.connectorId,
        connectorVersion: source.connectorVersion,
        mode: source.mode,
        label: source.label,
        state: source.state,
        config: sourceConfigSummary(source.config),
      };
      output(command, value, [
        "CareerOps source configured locally — no network request was made",
        `Source: ${source.sourceId}`,
        `Connector: ${source.connectorId} (${source.mode})`,
        `State: ${source.state}`,
        source.config.kind === "usajobs"
          ? "USAJOBS uses only the configured environment-variable names at refresh time; values were not read or displayed while adding this source."
          : "Run `careerops research --all --workspace ...` only when the user has approved a public-source refresh.",
      ]);
      return 0;
    }
    if (command.kind === "sources-disable" || command.kind === "sources-enable" || command.kind === "sources-remove") {
      const source = command.kind === "sources-disable"
        ? ledger.disableSource(command.sourceId)
        : command.kind === "sources-enable"
          ? ledger.enableSource(command.sourceId)
          : ledger.removeSource(command.sourceId);
      output(command, {
        sourceId: source.sourceId,
        sourceConfigVersionId: source.versionId,
        connectorId: source.connectorId,
        state: source.state,
      }, [
        "CareerOps source state recorded locally",
        `Source: ${source.sourceId}`,
        `State: ${source.state}`,
        "Prior source configuration and listing provenance remain immutable in the external ledger.",
      ]);
      return 0;
    }
    if (command.kind === "apply") {
      const result = await runApply(ledger, workspace, command.selector);
      if (command.json) {
        console.log(JSON.stringify({
          status: "review-required-no-submission",
          resolvedFrom: result.resolvedFrom,
          packet: result.packet,
          markdownPath: result.markdownPath,
          jsonPath: result.jsonPath,
          archivePath: result.archivePath,
        }, null, 2));
      } else {
        console.log(applySummary(result));
      }
      return 0;
    }
    if (command.kind === "greenhouse-inspect") {
      const result = await inspectGreenhouseForm(ledger, workspace, command.packetId);
      output(command, result, [
        "Greenhouse public form inspected locally",
        `Form snapshot: ${result.formSnapshotId}`,
        `Safety status: ${result.safetyStatus}`,
        `Fields: ${result.fieldCount}; required field entries: ${result.requiredFieldCount}`,
        `Required field names: ${result.requiredFieldNames.join(", ") || "none"}`,
        `Required field groups (one value per group): ${result.requiredFieldGroups.map((group) => group.join(" / ")).join("; ") || "none"}`,
        `Field manifest (IDs/types only): ${result.fields.map((field) => `${field.name}:${field.type}${field.required ? " (required)" : ""}`).join(", ") || "none"}`,
        `Sensitive/unsupported categories: ${result.sensitivityCategoryCount}`,
        "No application data was collected or sent.",
      ]);
      return 0;
    }
    if (command.kind === "greenhouse-prepare") {
      const result = await prepareGreenhouseManifest(ledger, workspace, command.formSnapshotId, command.dataPath);
      output(command, result, [
        "Greenhouse private application manifest prepared",
        `Manifest: ${result.manifestId}`,
        `Form snapshot: ${result.formSnapshotId}`,
        `Validated field entries: ${result.fieldCount}; attachments: ${result.attachmentCount}`,
        "No network request or application submission occurred.",
      ]);
      return 0;
    }
    if (command.kind === "greenhouse-consent") {
      const result = await createGreenhouseConsent(
        ledger,
        workspace,
        command.manifestId,
        command.expiresIn,
        command.approvalStatement,
      );
      output(command, result, [
        "Greenhouse local consent created",
        `Consent: ${result.consentId}`,
        `Manifest: ${result.manifestId}`,
        `Expires: ${result.expiresAt}`,
        "Greenhouse POST remains unavailable because CareerOps does not accept employer API credentials.",
      ]);
      return 0;
    }
    if (command.kind === "greenhouse-status") {
      if (command.selector.kind === "attempt") {
        const result = greenhouseAttemptStatus(ledger, command.selector.id);
        output(command, result, [
          "Greenhouse local attempt status",
          `Attempt: ${result.attemptId}`,
          `Manifest: ${result.manifestId}`,
          `State: ${result.state}`,
          "No Greenhouse POST is available through CareerOps.",
        ]);
      } else {
        const result = await greenhouseConsentStatus(ledger, workspace, command.selector.id);
        output(command, result, [
          "Greenhouse local consent status",
          `Consent: ${result.consentId}`,
          `Manifest: ${result.manifestId}`,
          `State: ${result.state}`,
          "Dispatch: unavailable — employer credential required and never collected.",
        ]);
      }
      return 0;
    }
    if (command.kind === "greenhouse-send") {
      // The provider capability gate deliberately runs before loading the consent or private manifest.
      await sendGreenhouseApplication(ledger, workspace, command.consentId, command.approvalStatement);
    }
    // `sendGreenhouseApplication` always throws. This protects future changes from treating a fall-through as success.
    throw new CareerOpsError("GREENHOUSE_SUBMISSION_DISABLED", "CareerOps did not send a Greenhouse application.");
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
