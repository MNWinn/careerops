import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import type { CountryClassification, JobInput, NormalizedJob } from "./domain.js";
import { CareerOpsError } from "./errors.js";
import { assessLocation } from "./location.js";
import { canonicalPublicSourceUrl } from "./url-safety.js";
import { cleanPlainText, hashJson, hashText, normalizeText, nowIso, truncate, uniqueStrings } from "./utils.js";

const SKILL_LEXICON = [
  "TypeScript",
  "JavaScript",
  "Node.js",
  "React",
  "Python",
  "SQL",
  "PostgreSQL",
  "SQLite",
  "AWS",
  "Docker",
  "Kubernetes",
  "Terraform",
  "GraphQL",
  "Git",
  "CI/CD",
  "Go",
  "Java",
  "C#",
  "Rust",
  "Figma",
  "Linux",
  "Redis",
  "MongoDB",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanPlainText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function recordString(record: Record<string, unknown>, key: string): string | undefined {
  return stringValue(record[key]);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">");
}

/** Text-only extraction; it never executes page scripts or downloads page assets. */
export function htmlToText(html: string): string {
  return cleanPlainText(
    decodeEntities(
      html
        .replace(/<!--[\s\S]*?-->/gu, " ")
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
        .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/giu, " ")
        .replace(/<[^>]+>/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
    ),
  );
}

export function extractSkills(text: string): string[] {
  const normalized = normalizeText(text);
  const skills: string[] = [];
  for (const skill of SKILL_LEXICON) {
    const key = normalizeText(skill);
    if (` ${normalized} `.includes(` ${key} `)) {
      skills.push(skill);
    }
  }
  return uniqueStrings(skills);
}

/** Conservative country classification. Unknown is intentionally not treated as US. */
export function inferCountry(location: string, suppliedCountry?: string): CountryClassification {
  return assessLocation(location, suppliedCountry).country;
}

function fixtureSourceKey(input: JobInput, sourceFile: string): string {
  let canonicalSourceFile = resolve(sourceFile);
  try {
    canonicalSourceFile = realpathSync(canonicalSourceFile);
  } catch {
    // Unit callers may normalize an in-memory fixture path that does not exist yet.
  }
  const sourceScope = hashText(canonicalSourceFile).slice(0, 20);
  if (input.id !== undefined) {
    return `fixture:${sourceScope}:id:${hashText(input.id).slice(0, 20)}`;
  }
  return `fixture:${sourceScope}:record:${hashJson(input).slice(0, 24)}`;
}

/** Normalize a validated local fixture/public-data record into a ledger snapshot. */
export function normalizeFixtureJob(input: JobInput, sourceFile: string, fetchedAt = nowIso()): NormalizedJob {
  const description = cleanPlainText(input.description ?? "");
  const location = cleanPlainText(input.location ?? "Not stated") || "Not stated";
  const assessment = assessLocation(location, input.country);
  const sourceKey = fixtureSourceKey(input, sourceFile);
  const skills = uniqueStrings(input.skills ?? extractSkills(description));
  const publicUrl = input.url === undefined ? undefined : canonicalPublicSourceUrl(input.url);
  const job: NormalizedJob = {
    id: sourceKey,
    title: cleanPlainText(input.title),
    company: cleanPlainText(input.company),
    location,
    country: assessment.country,
    ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
    description,
    skills,
    remote: looksRemote(location, description, input.remote),
    sponsorship: input.sponsorship ?? "not-specified",
    source: {
      type: "fixture",
      sourceUrl: publicUrl ?? `fixture://${encodeURIComponent(basename(sourceFile))}`,
      sourceKey,
      fetchedAt,
      freshness: "static-fixture",
      contentHash: hashJson(input),
      detailed: description.length >= 180,
    },
  };
  if (publicUrl !== undefined) job.url = publicUrl;
  if (input.employmentType !== undefined) job.employmentType = cleanPlainText(input.employmentType);
  if (input.salaryMinUsd !== undefined) job.salaryMinUsd = input.salaryMinUsd;
  return job;
}

function looksRemote(location: string, description: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const sourceText = `${location} ${description}`;
  if (/\b(?:no|not|non)[\s-]+remote\b/iu.test(sourceText)) {
    return false;
  }
  return /\b(remote|distributed)\b/iu.test(sourceText);
}

function greenhouseLocation(record: Record<string, unknown>): string {
  const location = record.location;
  if (isRecord(location)) {
    return recordString(location, "name") ?? "Not stated";
  }
  return "Not stated";
}

function greenhouseDepartments(record: Record<string, unknown>): string[] {
  const departments = record.departments;
  if (!Array.isArray(departments)) {
    return [];
  }
  return departments.flatMap((department) => {
    if (!isRecord(department)) return [];
    const name = recordString(department, "name");
    return name === undefined ? [] : [name];
  });
}

function greenhouseId(record: Record<string, unknown>): string | undefined {
  const id = record.id;
  if (typeof id === "number" && Number.isFinite(id)) {
    return String(id);
  }
  return typeof id === "string" ? stringValue(id) : undefined;
}

function greenhousePublicUrl(value: string | undefined, boardToken: string, index: number): string | undefined {
  if (value === undefined) return undefined;
  try {
    return canonicalPublicSourceUrl(value);
  } catch {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned a job with an unsafe public URL.", {
      boardToken,
      index,
    });
  }
}

/**
 * Fetch only Greenhouse's documented public board endpoint. No credentials,
 * session cookies, login automation, or generalized job-board scraping occurs.
 */
export async function fetchGreenhouseBoard(boardToken: string): Promise<unknown> {
  if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(boardToken)) {
    throw new CareerOpsError("INVALID_ARGUMENT", "--greenhouse must be a simple public Greenhouse board token.");
  }
  const endpoint = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(boardToken)}/jobs?content=true`;
  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: {
        Accept: "application/json",
        "User-Agent": "CareerOps/0.1 (public-board research only)",
      },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Could not reach Greenhouse's public board API.", {
      boardToken,
      cause: cause instanceof Error ? cause.message : "network error",
    });
  }
  if (!response.ok) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse's public board API did not return jobs for that token.", {
      boardToken,
      status: response.status,
    });
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned an unreadable public-board response.", {
      boardToken,
    });
  }
}

/** Normalize a Greenhouse public API response and reject malformed board payloads clearly. */
export function normalizeGreenhouseBoard(boardToken: string, payload: unknown, fetchedAt = nowIso()): NormalizedJob[] {
  if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
    throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse's public board response did not include a jobs array.", {
      boardToken,
    });
  }

  const jobs: NormalizedJob[] = [];
  for (const [index, raw] of payload.jobs.entries()) {
    if (!isRecord(raw)) {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned an invalid job record.", {
        boardToken,
        index,
      });
    }
    const id = greenhouseId(raw);
    const title = recordString(raw, "title");
    if (id === undefined || title === undefined) {
      throw new CareerOpsError("GREENHOUSE_FETCH_FAILED", "Greenhouse returned a job without an ID or title.", {
        boardToken,
        index,
      });
    }
    const contentHtml = recordString(raw, "content") ?? "";
    const description = truncate(htmlToText(contentHtml), 20_000);
    const location = greenhouseLocation(raw);
    const assessment = assessLocation(location);
    const absoluteUrl = greenhousePublicUrl(recordString(raw, "absolute_url"), boardToken, index);
    const departmentText = greenhouseDepartments(raw).join(" ");
    const sourceKey = `greenhouse:${boardToken}:${id}`;
    const employmentType = recordString(raw, "employment_type");
    const job: NormalizedJob = {
      id: sourceKey,
      title,
      company: boardToken,
      location,
      country: assessment.country,
      ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
      description,
      skills: extractSkills(`${title} ${description} ${departmentText}`),
      remote: looksRemote(location, description, undefined),
      sponsorship: "not-specified",
      source: {
        type: "greenhouse-public-api",
        ...(absoluteUrl === undefined ? {} : { sourceUrl: absoluteUrl }),
        sourceKey,
        fetchedAt,
        freshness: "live-public-api",
        contentHash: hashJson(raw),
        detailed: description.length >= 180,
        contentType: "application/json",
      },
    };
    if (absoluteUrl !== undefined) job.url = absoluteUrl;
    if (employmentType !== undefined) job.employmentType = employmentType;
    jobs.push(job);
  }
  return jobs;
}

export function sourceRecordForJob(job: NormalizedJob): Record<string, unknown> {
  return {
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    country: job.country,
    ...(job.usState === undefined ? {} : { usState: job.usState }),
    source: job.source,
  };
}
