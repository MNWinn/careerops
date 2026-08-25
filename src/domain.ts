/** Shared, portable domain vocabulary for the local CareerOps ledger. */

export const PROFILE_SCHEMA_VERSION = 1;
export const PACKET_SCHEMA_VERSION = 1;

export type WorkAuthorization = "authorized-us" | "requires-sponsorship";
export type RemotePreference = "required" | "preferred" | "either";
export type SponsorshipPolicy = "available" | "not-available" | "not-specified";
export type CountryClassification = "US" | "NON_US" | "UNKNOWN";
export type UsStateCode =
  | "AL" | "AK" | "AZ" | "AR" | "CA" | "CO" | "CT" | "DE" | "FL" | "GA"
  | "HI" | "ID" | "IL" | "IN" | "IA" | "KS" | "KY" | "LA" | "ME" | "MD"
  | "MA" | "MI" | "MN" | "MS" | "MO" | "MT" | "NE" | "NV" | "NH" | "NJ"
  | "NM" | "NY" | "NC" | "ND" | "OH" | "OK" | "OR" | "PA" | "RI" | "SC"
  | "SD" | "TN" | "TX" | "UT" | "VT" | "VA" | "WA" | "WV" | "WI" | "WY" | "DC";
export type SourceType = "fixture" | "greenhouse-public-api" | "lever-public-api" | "usajobs-public-api" | "generic-url";
export type Freshness = "static-fixture" | "live-public-api" | "live-url";
export type Confidence = "high" | "medium" | "low";

export interface Identity {
  fullName: string;
  email?: string;
  city?: string;
  state?: string;
}

export interface Target {
  roles: string[];
  locations: string[];
}

export interface Experience {
  company: string;
  title: string;
  highlights: string[];
  skills: string[];
}

export interface EvidenceCardInput {
  /** A caller-supplied local label. CareerOps creates a version-scoped stored ID. */
  id?: string;
  claim: string;
  source: string;
  tags: string[];
}

export interface ProfilePreferences {
  remote: RemotePreference;
  employmentTypes: string[];
  minimumSalaryUsd?: number;
}

export interface ProfileConstraints {
  /** CareerOps MVP only considers roles that are clearly US-based. */
  usOnly: true;
  workAuthorization: WorkAuthorization;
  allowedStates: string[];
}

/** The validated profile file format. It is intentionally small and explicit. */
export interface ProfileInput {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  identity: Identity;
  target: Target;
  skills: string[];
  experience: Experience[];
  evidence: EvidenceCardInput[];
  preferences: ProfilePreferences;
  constraints: ProfileConstraints;
}

export interface ProfileVersion {
  id: string;
  fingerprint: string;
  createdAt: string;
  sourcePath: string;
  profile: ProfileInput;
}

export interface StoredEvidenceCard extends EvidenceCardInput {
  id: string;
  profileVersionId: string;
  createdAt: string;
}

export interface JobInput {
  id?: string;
  title: string;
  company: string;
  location?: string;
  country?: string;
  url?: string;
  description?: string;
  skills?: string[];
  remote?: boolean;
  employmentType?: string;
  sponsorship?: SponsorshipPolicy;
  salaryMinUsd?: number;
}

export interface SourceMetadata {
  type: SourceType;
  sourceUrl?: string;
  sourceKey: string;
  fetchedAt: string;
  freshness: Freshness;
  contentHash: string;
  detailed: boolean;
  contentType?: string;
  /** Compiled connector provenance for indexed public-source observations. */
  connectorId?: string;
  connectorVersion?: string;
  registryPolicyRevision?: string;
  /** Hash of the reviewed public config semantics used to normalize this snapshot. */
  connectorConfigFingerprint?: string;
  sourceConfigVersionId?: string;
  refreshRunId?: string;
  /** Required source attribution where a provider contract calls for it. */
  attribution?: string;
}

/** An immutable, normalized role snapshot used by matching and packet generation. */
export interface NormalizedJob {
  id: string;
  title: string;
  company: string;
  location: string;
  country: CountryClassification;
  /** Canonical postal code when a US state is explicitly parseable from the source. */
  usState?: UsStateCode;
  url?: string;
  description: string;
  skills: string[];
  remote: boolean;
  employmentType?: string;
  sponsorship: SponsorshipPolicy;
  salaryMinUsd?: number;
  source: SourceMetadata;
}

export interface JobSnapshot {
  id: string;
  createdAt: string;
  job: NormalizedJob;
  raw: unknown;
}

export interface ScoreBreakdown {
  role: number;
  skills: number;
  location: number;
  preferences: number;
  authorization: number;
}

export interface MatchExplanation {
  blockers: string[];
  matchedEvidence: string[];
  missingEvidence: string[];
  breakdown: ScoreBreakdown;
  notes: string[];
}

export interface MatchResult {
  score: number;
  confidence: Confidence;
  eligible: boolean;
  explanation: MatchExplanation;
}

export interface StoredMatch extends MatchResult {
  id: string;
  profileVersionId: string;
  jobSnapshotId: string;
  createdAt: string;
}

export interface ApplicationPacket {
  schemaVersion: typeof PACKET_SCHEMA_VERSION;
  packetId: string;
  createdAt: string;
  status: "review-required-no-submission";
  draftLimited: boolean;
  profileVersionId: string;
  jobSnapshotId: string;
  inputReference: string;
  job: NormalizedJob;
  match: MatchResult;
  evidenceUsed: StoredEvidenceCard[];
  safety: {
    submitted: false;
    browserLoginAutomation: false;
    captchaOrMfaBypass: false;
    autofillSubmitDeferred: true;
    futurePerApplicationConsentRequired: true;
  };
}

export interface ApplicationPacketRecord {
  packet: ApplicationPacket;
  markdownPath: string;
  jsonPath: string;
  archivePath: string;
}

export interface AuditEvent {
  id: string;
  eventType: string;
  createdAt: string;
  details: Record<string, unknown>;
}
