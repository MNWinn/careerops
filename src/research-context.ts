/**
 * A deliberately minimized, read-only view of the active profile for local
 * research planning. It excludes identity, contact details, experience prose,
 * evidence-card claims/sources, attachments, answers, and source paths.
 */

import type { ProfileVersion, RemotePreference, WorkAuthorization } from "./domain.js";
import { cleanPlainText, uniqueStrings } from "./utils.js";

export interface ResearchContext {
  profileVersionId: string;
  targetRoles: string[];
  skills: string[];
  targetLocations: string[];
  usOnly: true;
  allowedStates: string[];
  remotePreference: RemotePreference;
  employmentTypes: string[];
  minimumSalaryUsd?: number;
  workAuthorization: WorkAuthorization;
}

function bounded(values: string[], maximum: number): string[] {
  return uniqueStrings(values.map((value) => cleanPlainText(value).slice(0, 120))).slice(0, maximum);
}

/** Create the safe local context used by source planning and agent-facing CLI output. */
export function researchContextForProfile(profileVersion: ProfileVersion): ResearchContext {
  const profile = profileVersion.profile;
  return {
    profileVersionId: profileVersion.id,
    targetRoles: bounded(profile.target.roles, 8),
    // Skills are useful for a human/agent to understand matching, but source
    // connectors choose exactly which declared query fields can receive them.
    skills: bounded(profile.skills, 24),
    targetLocations: bounded(profile.target.locations, 12),
    usOnly: true,
    allowedStates: bounded(profile.constraints.allowedStates, 56),
    remotePreference: profile.preferences.remote,
    employmentTypes: bounded(profile.preferences.employmentTypes, 12),
    ...(profile.preferences.minimumSalaryUsd === undefined ? {} : { minimumSalaryUsd: profile.preferences.minimumSalaryUsd }),
    workAuthorization: profile.constraints.workAuthorization,
  };
}
