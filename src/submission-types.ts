/** Private, Greenhouse-specific submission artifacts. Raw answers only live in 0600 workspace files. */

export const GREENHOUSE_SUBMISSION_SCHEMA_VERSION = 1 as const;
/** Increment only with a reviewed change to the deterministic sensitivity policy. */
export const GREENHOUSE_FORM_POLICY_VERSION = 2 as const;
export const GREENHOUSE_PROVIDER = "greenhouse" as const;

/**
 * Stable, label-free categories permitted in Greenhouse SQLite/audit metadata.
 * Do not add raw labels, answer text, file names, or paths here.
 */
export const GREENHOUSE_FORM_SAFETY_CATEGORIES = [
  "malformed-schema",
  "eeo-or-compliance",
  "demographic",
  "data-compliance",
  "location-or-geocoding",
  "unrecognized-label",
  "eeo-or-demographic",
  "medical-or-accommodation",
  "government-id-or-identity",
  "criminal-or-background",
  "unknown-field-type",
  "unrecognized-field",
  "unknown-question-section",
  "unknown-question-property",
  "unsupported-required-field",
  "missing-required-core-field",
] as const;

export type GreenhouseFormSafetyStatus = "preparable" | "manual-required";
export type GreenhouseAttachmentName = "resume" | "cover_letter";

export interface GreenhouseFormField {
  name: string;
  type: string;
  required: boolean;
  questionIndex: number;
}

export interface GreenhouseRequiredGroup {
  fieldNames: string[];
  required: boolean;
}

/** Categories only; labels and answers are deliberately not copied to SQLite/audit rows. */
export interface GreenhouseFormSafetyAnalysis {
  status: GreenhouseFormSafetyStatus;
  categories: string[];
  fieldCount: number;
  requiredFieldCount: number;
  fields: GreenhouseFormField[];
  requiredGroups: GreenhouseRequiredGroup[];
}

export interface GreenhouseFormSnapshotArtifact {
  schemaVersion: typeof GREENHOUSE_SUBMISSION_SCHEMA_VERSION;
  kind: "greenhouse-form-snapshot";
  formSnapshotId: string;
  createdAt: string;
  provider: typeof GREENHOUSE_PROVIDER;
  endpoint: string;
  boardToken: string;
  jobPostId: string;
  packet: {
    packetId: string;
    packetHash: string;
    jobSnapshotId: string;
    jobContentHash: string;
  };
  /** Detail response without form-related fields; used to detect a changed current public job. */
  jobDetailHash: string;
  schemaHash: string;
  policyVersion: typeof GREENHOUSE_FORM_POLICY_VERSION;
  analysis: GreenhouseFormSafetyAnalysis;
  /** Public source schema. It can include labels, so it stays in the private workspace artifact. */
  schema: unknown;
}

export interface FrozenGreenhouseAttachment {
  path: string;
  filename: string;
  sha256: string;
  size: number;
  contentType: string;
}

export interface GreenhouseApplicationManifestArtifact {
  schemaVersion: typeof GREENHOUSE_SUBMISSION_SCHEMA_VERSION;
  kind: "greenhouse-application-manifest";
  manifestId: string;
  createdAt: string;
  provider: typeof GREENHOUSE_PROVIDER;
  method: "POST";
  endpoint: string;
  packet: {
    packetId: string;
    packetHash: string;
    jobSnapshotId: string;
    jobContentHash: string;
  };
  profile: {
    versionId: string;
    fingerprint: string;
  };
  form: {
    formSnapshotId: string;
    schemaHash: string;
    jobDetailHash: string;
  };
  data: {
    /** Raw contact/application answers remain in this private artifact only. */
    answers: Record<string, string>;
    attachments: Partial<Record<GreenhouseAttachmentName, FrozenGreenhouseAttachment>>;
    dataHash: string;
    requestHash: string;
    fieldCount: number;
    attachmentCount: number;
  };
}

export interface GreenhouseConsentArtifact {
  schemaVersion: typeof GREENHOUSE_SUBMISSION_SCHEMA_VERSION;
  kind: "greenhouse-single-post-consent";
  consentId: string;
  operation: "single-post";
  provider: typeof GREENHOUSE_PROVIDER;
  method: "POST";
  endpoint: string;
  packet: {
    packetId: string;
    packetHash: string;
    jobSnapshotId: string;
    jobContentHash: string;
  };
  profile: {
    versionId: string;
    fingerprint: string;
  };
  form: {
    formSnapshotId: string;
    schemaHash: string;
    jobDetailHash: string;
  };
  data: {
    manifestId: string;
    dataHash: string;
    requestHash: string;
  };
  approvalStatement: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  signature: string;
}

/** SQLite-facing records intentionally contain opaque IDs/references, never raw answers or paths. */
export interface StoredGreenhouseFormSnapshot {
  id: string;
  packetId: string;
  jobSnapshotId: string;
  boardToken: string;
  jobPostId: string;
  endpoint: string;
  packetHash: string;
  jobContentHash: string;
  jobDetailHash: string;
  schemaHash: string;
  policyVersion: typeof GREENHOUSE_FORM_POLICY_VERSION;
  safetyStatus: GreenhouseFormSafetyStatus;
  categories: string[];
  fieldCount: number;
  requiredFieldCount: number;
  createdAt: string;
}

export interface StoredGreenhouseManifest {
  id: string;
  formSnapshotId: string;
  packetId: string;
  profileVersionId: string;
  profileReference: string;
  dataReference: string;
  requestReference: string;
  fieldCount: number;
  attachmentCount: number;
  createdAt: string;
}

export interface StoredGreenhouseConsent {
  id: string;
  manifestId: string;
  expiresAt: string;
  approvalReference: string;
  createdAt: string;
}

export interface StoredGreenhouseAttempt {
  id: string;
  consentId: string;
  manifestId: string;
  targetReference: string;
  createdAt: string;
}

export interface StoredGreenhouseOutcome {
  id: string;
  attemptId: string;
  outcome: "server-accepted" | "server-rejected" | "submitted-unknown";
  httpStatusClass?: string;
  receiptReference?: string;
  createdAt: string;
}
