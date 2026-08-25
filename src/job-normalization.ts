/** Shared text/location normalization for reviewed listing connectors and fixtures. */

import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import type { CountryClassification, JobInput, NormalizedJob } from "./domain.js";
import { assessLocation } from "./location.js";
import { canonicalPublicSourceUrl } from "./url-safety.js";
import { cleanPlainText, hashJson, hashText, normalizeText, nowIso, uniqueStrings } from "./utils.js";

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
] as const;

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

export function looksRemote(location: string, description: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const sourceText = `${location} ${description}`;
  if (/\b(?:no|not|non)[\s-]+remote\b/iu.test(sourceText)) {
    return false;
  }
  return /\b(remote|distributed|telework|virtual)\b/iu.test(sourceText);
}

/** Minimal safe fallback when a raw source record is unavailable. */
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
