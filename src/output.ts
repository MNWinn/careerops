import type { ApplicationPacket, ProfileVersion } from "./domain.js";
import type { ApplyResult } from "./apply.js";
import { cleanPlainText, formatUsd } from "./utils.js";

export function profileSummary(profileVersion: ProfileVersion, workspacePath: string): string {
  const { profile } = profileVersion;
  return [
    "CareerOps setup complete (local-only)",
    `Workspace: ${cleanPlainText(workspacePath)}`,
    `Profile version: ${cleanPlainText(profileVersion.id)}`,
    `Profile fingerprint: ${cleanPlainText(profileVersion.fingerprint)}`,
    `Candidate: ${cleanPlainText(profile.identity.fullName)}`,
    `Target roles: ${cleanPlainText(profile.target.roles.join(", "))}`,
    `Skills: ${profile.skills.length}; experience entries: ${profile.experience.length}; evidence cards: ${profile.evidence.length}`,
    `Preferences: remote ${cleanPlainText(profile.preferences.remote)}; employment ${cleanPlainText(profile.preferences.employmentTypes.join(", ") || "not constrained")}; minimum ${formatUsd(profile.preferences.minimumSalaryUsd)}`,
    `Constraints: US-only; authorization ${cleanPlainText(profile.constraints.workAuthorization)}; allowed states ${cleanPlainText(profile.constraints.allowedStates.join(", ") || "all US states")}`,
    "This import is an immutable profile version in the external SQLite ledger. No data was written into a Git work tree.",
  ].join("\n");
}

export function applySummary(result: ApplyResult): string {
  const packet: ApplicationPacket = result.packet;
  return [
    "CareerOps application packet created — REVIEW REQUIRED",
    `Resolved from: ${cleanPlainText(result.resolvedFrom)}`,
    `Role: ${cleanPlainText(packet.job.company)} — ${cleanPlainText(packet.job.title)}`,
    `Match: ${packet.match.score}/100 (${cleanPlainText(packet.match.confidence)}; ${packet.match.eligible ? "eligible" : "blocked"})`,
    `Draft-limited: ${packet.draftLimited ? "yes — detailed source content was unavailable" : "no"}`,
    `Markdown packet: ${cleanPlainText(result.markdownPath)}`,
    `JSON packet: ${cleanPlainText(result.jsonPath)}`,
    `Archived job snapshot: ${cleanPlainText(result.archivePath)}`,
    "No application was sent. Eligible Greenhouse packets may enter local public-form/consent review, but direct Greenhouse POST remains unavailable without an employer credential that CareerOps never accepts.",
  ].join("\n");
}
