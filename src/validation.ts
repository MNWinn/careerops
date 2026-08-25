import { readFile } from "node:fs/promises";

import type {
  EvidenceCardInput,
  Experience,
  Identity,
  JobInput,
  ProfileConstraints,
  ProfileInput,
  ProfilePreferences,
  RemotePreference,
  SponsorshipPolicy,
  Target,
  WorkAuthorization,
} from "./domain.js";
import { PROFILE_SCHEMA_VERSION } from "./domain.js";
import { CareerOpsError } from "./errors.js";
import { canonicalUsState } from "./location.js";
import { canonicalPublicSourceUrl } from "./url-safety.js";
import { cleanPlainText, uniqueStrings } from "./utils.js";

export interface ValidationIssue {
  path: string;
  message: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown, path: string, issues: ValidationIssue[]): JsonRecord {
  if (!isRecord(value)) {
    issues.push({ path, message: "must be an object" });
    return {};
  }
  return value;
}

function knownKeys(record: JsonRecord, allowed: string[], path: string, issues: ValidationIssue[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      issues.push({ path: `${path}.${key}`, message: "is not a supported field" });
    }
  }
}

function requiredString(record: JsonRecord, key: string, path: string, issues: ValidationIssue[]): string {
  const value = record[key];
  const cleaned = typeof value === "string" ? cleanPlainText(value) : "";
  if (cleaned.length === 0) {
    issues.push({ path: `${path}.${key}`, message: "must be a non-empty plain-text string" });
    return "";
  }
  return cleaned;
}

function optionalString(record: JsonRecord, key: string, path: string, issues: ValidationIssue[]): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  const cleaned = typeof value === "string" ? cleanPlainText(value) : "";
  if (cleaned.length === 0) {
    issues.push({ path: `${path}.${key}`, message: "must be a non-empty plain-text string when supplied" });
    return undefined;
  }
  return cleaned;
}

function stringArray(
  record: JsonRecord,
  key: string,
  path: string,
  issues: ValidationIssue[],
  minimum = 0,
): string[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    issues.push({ path: `${path}.${key}`, message: "must be an array of non-empty strings" });
    return [];
  }

  const cleaned: string[] = [];
  for (const [index, item] of value.entries()) {
    const plainText = typeof item === "string" ? cleanPlainText(item) : "";
    if (plainText.length === 0) {
      issues.push({ path: `${path}.${key}[${index}]`, message: "must be a non-empty plain-text string" });
      continue;
    }
    cleaned.push(plainText);
  }

  const unique = uniqueStrings(cleaned);
  if (unique.length < minimum) {
    issues.push({ path: `${path}.${key}`, message: `must contain at least ${minimum} value(s)` });
  }
  return unique;
}

function optionalStringArray(
  record: JsonRecord,
  key: string,
  path: string,
  issues: ValidationIssue[],
): string[] | undefined {
  if (record[key] === undefined) {
    return undefined;
  }
  return stringArray(record, key, path, issues);
}

function optionalBoolean(record: JsonRecord, key: string, path: string, issues: ValidationIssue[]): boolean | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    issues.push({ path: `${path}.${key}`, message: "must be a boolean when supplied" });
    return undefined;
  }
  return value;
}

function optionalPositiveNumber(
  record: JsonRecord,
  key: string,
  path: string,
  issues: ValidationIssue[],
): number | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    issues.push({ path: `${path}.${key}`, message: "must be a non-negative finite number when supplied" });
    return undefined;
  }
  return value;
}

function throwIfIssues(issues: ValidationIssue[], subject: string): void {
  if (issues.length > 0) {
    throw new CareerOpsError("VALIDATION_ERROR", `${subject} did not match the CareerOps schema.`, {
      issues,
    });
  }
}

function validateIdentity(value: unknown, issues: ValidationIssue[]): Identity {
  const record = asRecord(value, "identity", issues);
  knownKeys(record, ["fullName", "email", "city", "state"], "identity", issues);
  const fullName = requiredString(record, "fullName", "identity", issues);
  const email = optionalString(record, "email", "identity", issues);
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    issues.push({ path: "identity.email", message: "must look like an email address when supplied" });
  }
  const city = optionalString(record, "city", "identity", issues);
  const state = optionalString(record, "state", "identity", issues);
  return {
    fullName,
    ...(email === undefined ? {} : { email }),
    ...(city === undefined ? {} : { city }),
    ...(state === undefined ? {} : { state }),
  };
}

function validateTarget(value: unknown, issues: ValidationIssue[]): Target {
  const record = asRecord(value, "target", issues);
  knownKeys(record, ["roles", "locations"], "target", issues);
  return {
    roles: stringArray(record, "roles", "target", issues, 1),
    locations: stringArray(record, "locations", "target", issues),
  };
}

function validateExperience(value: unknown, index: number, issues: ValidationIssue[]): Experience {
  const path = `experience[${index}]`;
  const record = asRecord(value, path, issues);
  knownKeys(record, ["company", "title", "highlights", "skills"], path, issues);
  return {
    company: requiredString(record, "company", path, issues),
    title: requiredString(record, "title", path, issues),
    highlights: stringArray(record, "highlights", path, issues),
    skills: stringArray(record, "skills", path, issues),
  };
}

function validateEvidence(value: unknown, index: number, issues: ValidationIssue[]): EvidenceCardInput {
  const path = `evidence[${index}]`;
  const record = asRecord(value, path, issues);
  knownKeys(record, ["id", "claim", "source", "tags"], path, issues);
  const id = optionalString(record, "id", path, issues);
  const evidence: EvidenceCardInput = {
    claim: requiredString(record, "claim", path, issues),
    source: requiredString(record, "source", path, issues),
    tags: stringArray(record, "tags", path, issues, 1),
  };
  if (id !== undefined) {
    evidence.id = id;
  }
  return evidence;
}

function validatePreferences(value: unknown, issues: ValidationIssue[]): ProfilePreferences {
  const record = asRecord(value, "preferences", issues);
  knownKeys(record, ["remote", "employmentTypes", "minimumSalaryUsd"], "preferences", issues);
  const remoteValue = requiredString(record, "remote", "preferences", issues);
  const allowedRemote: RemotePreference[] = ["required", "preferred", "either"];
  const remote = allowedRemote.includes(remoteValue as RemotePreference)
    ? (remoteValue as RemotePreference)
    : "either";
  if (!allowedRemote.includes(remoteValue as RemotePreference)) {
    issues.push({ path: "preferences.remote", message: "must be required, preferred, or either" });
  }
  const minimumSalaryUsd = optionalPositiveNumber(record, "minimumSalaryUsd", "preferences", issues);
  return {
    remote,
    employmentTypes: stringArray(record, "employmentTypes", "preferences", issues),
    ...(minimumSalaryUsd === undefined ? {} : { minimumSalaryUsd }),
  };
}

function validateConstraints(value: unknown, issues: ValidationIssue[]): ProfileConstraints {
  const record = asRecord(value, "constraints", issues);
  knownKeys(record, ["usOnly", "workAuthorization", "allowedStates"], "constraints", issues);
  if (record.usOnly !== true) {
    issues.push({ path: "constraints.usOnly", message: "must be true; this MVP is US-only" });
  }
  const authorizationValue = requiredString(record, "workAuthorization", "constraints", issues);
  const allowedAuthorization: WorkAuthorization[] = ["authorized-us", "requires-sponsorship"];
  const workAuthorization = allowedAuthorization.includes(authorizationValue as WorkAuthorization)
    ? (authorizationValue as WorkAuthorization)
    : "authorized-us";
  if (!allowedAuthorization.includes(authorizationValue as WorkAuthorization)) {
    issues.push({
      path: "constraints.workAuthorization",
      message: "must be authorized-us or requires-sponsorship",
    });
  }
  const allowedStates = stringArray(record, "allowedStates", "constraints", issues);
  for (const [index, state] of allowedStates.entries()) {
    if (canonicalUsState(state) === undefined) {
      issues.push({
        path: `constraints.allowedStates[${index}]`,
        message: "must be a full US state name, District of Columbia, or a two-letter US postal code",
      });
    }
  }
  return {
    usOnly: true,
    workAuthorization,
    allowedStates,
  };
}

/** Validate and normalize an importable user profile without retaining the raw input. */
export function validateProfile(value: unknown): ProfileInput {
  const issues: ValidationIssue[] = [];
  const root = asRecord(value, "profile", issues);
  knownKeys(
    root,
    ["schemaVersion", "identity", "target", "skills", "experience", "evidence", "preferences", "constraints"],
    "profile",
    issues,
  );
  if (root.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    issues.push({ path: "schemaVersion", message: `must equal ${PROFILE_SCHEMA_VERSION}` });
  }

  const experienceRaw = root.experience;
  const experience = Array.isArray(experienceRaw)
    ? experienceRaw.map((entry, index) => validateExperience(entry, index, issues))
    : (() => {
        issues.push({ path: "experience", message: "must be an array" });
        return [] as Experience[];
      })();

  const evidenceRaw = root.evidence;
  const evidence = Array.isArray(evidenceRaw)
    ? evidenceRaw.map((entry, index) => validateEvidence(entry, index, issues))
    : (() => {
        issues.push({ path: "evidence", message: "must be an array" });
        return [] as EvidenceCardInput[];
      })();
  if (evidence.length === 0) {
    issues.push({ path: "evidence", message: "must contain at least one source-backed evidence card" });
  }

  const profile: ProfileInput = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    identity: validateIdentity(root.identity, issues),
    target: validateTarget(root.target, issues),
    skills: stringArray(root, "skills", "profile", issues, 1),
    experience,
    evidence,
    preferences: validatePreferences(root.preferences, issues),
    constraints: validateConstraints(root.constraints, issues),
  };
  throwIfIssues(issues, "Profile");
  return profile;
}

function validateUrl(value: string, path: string, issues: ValidationIssue[]): string {
  try {
    return canonicalPublicSourceUrl(value);
  } catch {
    issues.push({ path, message: "must be a safe public http(s) URL without credentials or sensitive query values" });
    return "";
  }
}

function validateJob(value: unknown, index: number, issues: ValidationIssue[]): JobInput {
  const path = `jobs[${index}]`;
  const record = asRecord(value, path, issues);
  knownKeys(
    record,
    [
      "id",
      "title",
      "company",
      "location",
      "country",
      "url",
      "description",
      "skills",
      "remote",
      "employmentType",
      "sponsorship",
      "salaryMinUsd",
    ],
    path,
    issues,
  );

  const input: JobInput = {
    title: requiredString(record, "title", path, issues),
    company: requiredString(record, "company", path, issues),
  };
  const id = optionalString(record, "id", path, issues);
  const location = optionalString(record, "location", path, issues);
  const country = optionalString(record, "country", path, issues);
  const url = optionalString(record, "url", path, issues);
  const description = optionalString(record, "description", path, issues);
  const skills = optionalStringArray(record, "skills", path, issues);
  const remote = optionalBoolean(record, "remote", path, issues);
  const employmentType = optionalString(record, "employmentType", path, issues);
  const sponsorship = optionalString(record, "sponsorship", path, issues);
  const salaryMinUsd = optionalPositiveNumber(record, "salaryMinUsd", path, issues);

  const allowedSponsorship: SponsorshipPolicy[] = ["available", "not-available", "not-specified"];
  if (sponsorship !== undefined && !allowedSponsorship.includes(sponsorship as SponsorshipPolicy)) {
    issues.push({ path: `${path}.sponsorship`, message: "must be available, not-available, or not-specified" });
  }

  if (id !== undefined) input.id = id;
  if (location !== undefined) input.location = location;
  if (country !== undefined) input.country = country;
  if (url !== undefined) input.url = validateUrl(url, `${path}.url`, issues);
  if (description !== undefined) input.description = description;
  if (skills !== undefined) input.skills = skills;
  if (remote !== undefined) input.remote = remote;
  if (employmentType !== undefined) input.employmentType = employmentType;
  if (sponsorship !== undefined && allowedSponsorship.includes(sponsorship as SponsorshipPolicy)) {
    input.sponsorship = sponsorship as SponsorshipPolicy;
  }
  if (salaryMinUsd !== undefined) input.salaryMinUsd = salaryMinUsd;
  return input;
}

/** Accept a bare array or { schemaVersion: 1, jobs: [...] } fixture/public-data file. */
export function validateJobFile(value: unknown): JobInput[] {
  const issues: ValidationIssue[] = [];
  let entries: unknown[] = [];

  if (Array.isArray(value)) {
    entries = value;
  } else {
    const root = asRecord(value, "jobFile", issues);
    knownKeys(root, ["schemaVersion", "jobs"], "jobFile", issues);
    if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
      issues.push({ path: "jobFile.schemaVersion", message: "must equal 1 when supplied" });
    }
    if (Array.isArray(root.jobs)) {
      entries = root.jobs;
    } else {
      issues.push({ path: "jobFile.jobs", message: "must be an array" });
    }
  }

  const jobs = entries.map((entry, index) => validateJob(entry, index, issues));
  const seenIds = new Map<string, number>();
  for (const [index, job] of jobs.entries()) {
    if (job.id === undefined) continue;
    const key = job.id.toLowerCase();
    const previous = seenIds.get(key);
    if (previous !== undefined) {
      issues.push({ path: `jobs[${index}].id`, message: `duplicates jobs[${previous}].id; IDs must be unique within a source file` });
    } else {
      seenIds.set(key, index);
    }
  }
  throwIfIssues(issues, "Job input");
  return jobs;
}

async function loadJsonFile(path: string, subject: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    throw new CareerOpsError("INPUT_FILE_UNREADABLE", `Could not read ${subject} file: ${path}`, {
      cause: cause instanceof Error ? cause.message : "unknown read error",
    });
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CareerOpsError("VALIDATION_ERROR", `${subject} file is not valid JSON.`, {
      path,
    });
  }
}

export async function loadAndValidateProfile(path: string): Promise<ProfileInput> {
  return validateProfile(await loadJsonFile(path, "Profile"));
}

export async function loadAndValidateJobFile(path: string): Promise<JobInput[]> {
  return validateJobFile(await loadJsonFile(path, "Job input"));
}
