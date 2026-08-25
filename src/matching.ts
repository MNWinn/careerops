import type {
  Confidence,
  MatchExplanation,
  MatchResult,
  NormalizedJob,
  ProfileInput,
  ScoreBreakdown,
} from "./domain.js";
import { canonicalUsState } from "./location.js";
import { normalizeText, textTokens, uniqueStrings } from "./utils.js";

function phraseMatches(left: string, right: string): boolean {
  const normalizedLeft = normalizeText(left);
  const normalizedRight = normalizeText(right);
  if (normalizedLeft.length === 0 || normalizedRight.length === 0) {
    return false;
  }
  return normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft);
}

function tokenOverlap(left: string, right: string): number {
  const leftTokens = new Set(textTokens(left));
  const rightTokens = new Set(textTokens(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  let shared = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) {
      shared += 1;
    }
  }
  return shared / Math.min(leftTokens.size, rightTokens.size);
}

function titleAlignment(targetRoles: string[], title: string): { score: number; role?: string } {
  for (const role of targetRoles) {
    if (phraseMatches(title, role)) {
      return { score: 30, role };
    }
  }
  for (const role of targetRoles) {
    if (tokenOverlap(title, role) >= 0.6) {
      return { score: 15, role };
    }
  }
  return { score: 0 };
}

function profileSkillMap(profile: ProfileInput): Map<string, string> {
  const values = [
    ...profile.skills,
    ...profile.experience.flatMap((experience) => experience.skills),
    ...profile.evidence.flatMap((evidence) => evidence.tags),
  ];
  const mapped = new Map<string, string>();
  for (const value of values) {
    const key = normalizeText(value);
    if (key.length > 0 && !mapped.has(key)) {
      mapped.set(key, value);
    }
  }
  return mapped;
}

function evidenceMatchesJob(profile: ProfileInput, job: NormalizedJob): string[] {
  const requirementText = `${job.title} ${job.skills.join(" ")} ${job.description}`;
  const result: string[] = [];
  for (const evidence of profile.evidence) {
    const matchingTags = evidence.tags.filter((tag) => phraseMatches(requirementText, tag));
    if (matchingTags.length > 0) {
      result.push(`${evidence.claim} — ${evidence.source} (tags: ${matchingTags.join(", ")})`);
    }
  }
  return uniqueStrings(result);
}

function locationScore(profile: ProfileInput, job: NormalizedJob, blockers: string[], missing: string[]): number {
  if (job.country !== "US") {
    blockers.push(
      job.country === "NON_US"
        ? "Role is explicitly outside the United States; the active profile is US-only."
        : "Role location is not clearly US-based; the active profile is US-only.",
    );
    return 0;
  }

  if (profile.constraints.allowedStates.length > 0 && !job.remote) {
    const allowedStateCodes = profile.constraints.allowedStates
      .map(canonicalUsState)
      .filter((state): state is NonNullable<typeof state> => state !== undefined);
    if (job.usState === undefined) {
      blockers.push("Role does not state a canonical US state required by the profile's allowed-state constraint.");
      return 0;
    }
    if (!allowedStateCodes.includes(job.usState)) {
      blockers.push("Role location is outside the profile's allowed US states.");
      return 0;
    }
  }

  if (job.remote) {
    return 15;
  }
  if (profile.target.locations.length === 0) {
    return 15;
  }
  if (
    profile.target.locations.some(
      (location) => phraseMatches(job.location, location) || (job.country === "US" && normalizeText(location) === "united states"),
    )
  ) {
    return 15;
  }
  missing.push("Preferred location alignment is not explicit in the job snapshot.");
  return 8;
}

function preferenceScore(profile: ProfileInput, job: NormalizedJob, missing: string[]): number {
  let score = 0;
  if (profile.preferences.remote === "either") {
    score += 5;
  } else if (profile.preferences.remote === "required") {
    if (job.remote) {
      score += 5;
    } else {
      missing.push("Profile requires remote work, but this snapshot does not identify the role as remote.");
    }
  } else if (job.remote) {
    score += 5;
  } else {
    score += 2;
  }

  const desiredEmployment = profile.preferences.employmentTypes;
  if (desiredEmployment.length === 0) {
    score += 3;
  } else if (job.employmentType === undefined) {
    score += 1;
    missing.push("Employment type was not stated by the job source.");
  } else if (desiredEmployment.some((type) => phraseMatches(type, job.employmentType ?? ""))) {
    score += 3;
  } else {
    missing.push(`Employment type (${job.employmentType}) does not match profile preferences.`);
  }

  const minimum = profile.preferences.minimumSalaryUsd;
  if (minimum === undefined) {
    score += 2;
  } else if (job.salaryMinUsd === undefined) {
    score += 1;
    missing.push("The job source does not state a salary floor for the profile's minimum salary preference.");
  } else if (job.salaryMinUsd >= minimum) {
    score += 2;
  } else {
    missing.push("The stated job salary floor is below the profile's minimum salary preference.");
  }
  return score;
}

function authorizationScore(profile: ProfileInput, job: NormalizedJob, blockers: string[], missing: string[]): number {
  if (profile.constraints.workAuthorization === "authorized-us") {
    return 10;
  }
  if (job.sponsorship === "not-available") {
    blockers.push("Profile requires sponsorship, but the job source says sponsorship is not available.");
    return 0;
  }
  if (job.sponsorship === "available") {
    return 10;
  }
  missing.push("Sponsorship availability is not stated by the job source.");
  return 4;
}

function confidenceFor(profile: ProfileInput, job: NormalizedJob): Confidence {
  const hasProfileEvidence = profile.evidence.length > 0;
  const sourceComplete = job.source.detailed && job.description.length >= 180;
  const locationKnown = job.country !== "UNKNOWN";
  const skillsKnown = job.skills.length > 0;
  if (hasProfileEvidence && sourceComplete && locationKnown && skillsKnown) {
    return "high";
  }
  if (hasProfileEvidence && (sourceComplete || (locationKnown && skillsKnown))) {
    return "medium";
  }
  return "low";
}

/**
 * A deliberately deterministic, inspectable 100-point score. Hard constraints
 * (US location, allowed states, and explicitly unavailable sponsorship) force an
 * ineligible result and score of zero rather than hiding the conflict.
 */
export function scoreJob(profile: ProfileInput, job: NormalizedJob): MatchResult {
  const blockers: string[] = [];
  const missingEvidence: string[] = [];
  const matchedEvidence = evidenceMatchesJob(profile, job);
  const role = titleAlignment(profile.target.roles, job.title);
  const profileSkills = profileSkillMap(profile);
  const requiredSkills = uniqueStrings(job.skills);
  const matchedSkills = requiredSkills.filter((skill) => profileSkills.has(normalizeText(skill)));
  const missingSkills = requiredSkills.filter((skill) => !profileSkills.has(normalizeText(skill)));

  if (role.score === 0) {
    missingEvidence.push(`No configured target role clearly aligns with “${job.title}”.`);
  }
  let skills = 0;
  if (requiredSkills.length === 0) {
    missingEvidence.push("The job source did not expose a structured skills list; skill scoring remains conservative.");
  } else {
    skills = Math.round((35 * matchedSkills.length) / requiredSkills.length);
    if (missingSkills.length > 0) {
      missingEvidence.push(`Missing or unproven job skills: ${missingSkills.join(", ")}`);
    }
  }

  const location = locationScore(profile, job, blockers, missingEvidence);
  const preferences = preferenceScore(profile, job, missingEvidence);
  const authorization = authorizationScore(profile, job, blockers, missingEvidence);
  const breakdown: ScoreBreakdown = {
    role: role.score,
    skills,
    location,
    preferences,
    authorization,
  };
  const eligible = blockers.length === 0;
  const unconstrainedScore = Object.values(breakdown).reduce((sum, value) => sum + value, 0);
  const score = eligible ? Math.max(0, Math.min(100, Math.round(unconstrainedScore))) : 0;
  const notes = [
    "Score weights: role 30, skills 35, US/location 15, preferences 10, authorization 10.",
    role.role === undefined ? "No configured target role aligned with the job title." : `Target-role alignment: ${role.role}.`,
    requiredSkills.length === 0 ? "No structured job skill list was available." : `Declared profile skills matched: ${matchedSkills.join(", ") || "none"}.`,
    `Source freshness: ${job.source.freshness}; fetched ${job.source.fetchedAt}.`,
    job.source.detailed
      ? "Source supplied extractable role detail."
      : "Source detail is limited; review the original source before relying on this match.",
  ];
  const explanation: MatchExplanation = {
    blockers: uniqueStrings(blockers),
    matchedEvidence: uniqueStrings(matchedEvidence),
    missingEvidence: uniqueStrings(missingEvidence),
    breakdown,
    notes,
  };
  return {
    score,
    confidence: confidenceFor(profile, job),
    eligible,
    explanation,
  };
}
