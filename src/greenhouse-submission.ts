import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rm, writeFile, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import type { ApplicationPacket, JobSnapshot, ProfileVersion } from "./domain.js";
import { CareerOpsError } from "./errors.js";
import { htmlToText, parseGreenhouseSourceKey, validateGreenhouseBoardToken, validateGreenhouseJobId } from "./jobs.js";
import type { Ledger } from "./ledger.js";
import type {
  FrozenGreenhouseAttachment,
  GreenhouseApplicationManifestArtifact,
  GreenhouseAttachmentName,
  GreenhouseConsentArtifact,
  GreenhouseFormField,
  GreenhouseFormSafetyAnalysis,
  GreenhouseFormSnapshotArtifact,
  GreenhouseRequiredGroup,
  StoredGreenhouseFormSnapshot,
} from "./submission-types.js";
import { GREENHOUSE_FORM_POLICY_VERSION, GREENHOUSE_PROVIDER, GREENHOUSE_SUBMISSION_SCHEMA_VERSION } from "./submission-types.js";
import { canonicalJson, cleanPlainText, hashJson, newId, normalizeText, nowIso, pathIsWithin, safeFilename } from "./utils.js";
import { assertSubmissionWorkspace, openExternalSubmissionFile } from "./workspace.js";
import type { Workspace } from "./workspace.js";

/** The only remote origin this module ever constructs. */
export const GREENHOUSE_API_ORIGIN = "https://boards-api.greenhouse.io";
const MAX_FORM_RESPONSE_BYTES = 1_000_000;
const MAX_APPLICATION_DATA_BYTES = 1_000_000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const CONSENT_KEY_FILE = ".greenhouse-consent-hmac-v1";

const SENSITIVE_LABEL_RULES: Array<{ category: string; expression: RegExp }> = [
  { category: "eeo-or-demographic", expression: /\b(?:race|color|ethnic(?:ity)?|hispanic|latino|indigenous|national origin|gender|sex|transgender|veteran|military status|disab(?:ility|led)|religi(?:on|ous)|creed|sexual orientation|lgbtq|pronoun|marital status|age|self[ -]?identif)\b/iu },
  { category: "medical-or-accommodation", expression: /\b(?:medical|health|mental health|accommodation|pregnan(?:t|cy)|drug test)\b/iu },
  { category: "government-id-or-identity", expression: /\b(?:social security|\bssn\b|date of birth|\bdob\b|passport|driver(?:'s)? license|citizen(?:ship)?|nationality|immigration|visa|biometric|photo|work authorization|authorized to work|right to work)\b/iu },
  { category: "criminal-or-background", expression: /\b(?:criminal|arrest|conviction|felony|offender|incarcerat|background check)\b/iu },
  { category: "location-or-geocoding", expression: /\b(?:latitude|longitude|geocode|geolocation)\b/iu },
];

const SUPPORTED_FIELD_TYPES = new Set(["input_text", "input_file", "input_hidden", "textarea"]);
const SUPPORTED_ANSWER_NAMES = new Set(["first_name", "last_name", "email", "phone", "mapped_url_token"]);
const SUPPORTED_ATTACHMENT_NAMES = new Set<GreenhouseAttachmentName>(["resume", "cover_letter"]);
const REQUIRED_GREENHOUSE_CORE_FIELDS = ["first_name", "last_name", "email"] as const;

interface JsonRecord {
  [key: string]: unknown;
}

interface ApplicationDataInput {
  answers: Record<string, string>;
  attachments: Partial<Record<GreenhouseAttachmentName, string>>;
}

interface VerifiedForm {
  artifact: GreenhouseFormSnapshotArtifact;
  record: StoredGreenhouseFormSnapshot;
  packet: ApplicationPacket;
  snapshot: JobSnapshot;
  profile: ProfileVersion;
}

interface VerifiedManifest {
  artifact: GreenhouseApplicationManifestArtifact;
  form: VerifiedForm;
}

interface StagedArtifact {
  finalPath: string;
  temporaryPath: string;
}

/** Stage owned private artifacts before a ledger write and compensate on failure. */
class SubmissionArtifactTransaction {
  private readonly staged: StagedArtifact[] = [];
  private readonly promoted: string[] = [];

  public async stage(finalPath: string, contents: string): Promise<void> {
    try {
      await lstat(finalPath);
      throw new CareerOpsError("WORKSPACE_ERROR", "A private Greenhouse artifact ID already exists; CareerOps will not overwrite it.");
    } catch (cause) {
      if (cause instanceof CareerOpsError) throw cause;
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new CareerOpsError("WORKSPACE_ERROR", "Could not safely stage a private Greenhouse artifact.");
      }
    }
    const temporaryPath = `${finalPath}.${newId("write")}.tmp`;
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    this.staged.push({ finalPath, temporaryPath });
  }

  public async promote(): Promise<void> {
    for (const artifact of this.staged) {
      // link() is no-clobber, unlike rename(), so a concurrent replacement
      // cannot cause CareerOps to overwrite an artifact it did not create.
      await link(artifact.temporaryPath, artifact.finalPath);
      this.promoted.push(artifact.finalPath);
      await rm(artifact.temporaryPath);
    }
  }

  public async rollback(): Promise<void> {
    await Promise.all([
      ...this.staged.map(({ temporaryPath }) => rm(temporaryPath, { force: true }).catch(() => undefined)),
      ...this.promoted.map((path) => rm(path, { force: true }).catch(() => undefined)),
    ]);
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = cleanPlainText(value);
  return clean.length === 0 ? undefined : clean;
}

function stringId(value: unknown): string | undefined {
  // A JSON number that cannot be represented exactly must not silently select a
  // neighboring Greenhouse job-post ID.
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" ? stringValue(value) : undefined;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function opaqueId(value: string, prefix: string): string {
  const expression = new RegExp(`^${prefix}_[0-9a-f-]{36}$`, "u");
  if (!expression.test(value)) {
    throw new CareerOpsError("INVALID_ARGUMENT", "The requested Greenhouse artifact ID is invalid.");
  }
  return value;
}

function expectedPath(boardToken: string, jobId: string): string {
  return `/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(jobId)}`;
}

/** Documented Greenhouse application POST destination, without an arbitrary provider URL surface. */
export function greenhouseSubmitEndpoint(boardToken: string, jobId: string): string {
  const safeBoardToken = validateGreenhouseBoardToken(boardToken);
  const safeJobId = validateGreenhouseJobId(jobId);
  return `${GREENHOUSE_API_ORIGIN}${expectedPath(safeBoardToken, safeJobId)}`;
}

/** Documented anonymous GET form-detail destination. */
export function greenhouseFormEndpoint(boardToken: string, jobId: string): string {
  return `${greenhouseSubmitEndpoint(boardToken, jobId)}?questions=true`;
}

function assertTrustedGreenhouseEndpoint(endpoint: string, boardToken: string, jobId: string, formGet: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse artifact destination is invalid.");
  }
  const expected = expectedPath(validateGreenhouseBoardToken(boardToken), validateGreenhouseJobId(jobId));
  const expectedSearch = formGet ? "?questions=true" : "";
  if (parsed.origin !== GREENHOUSE_API_ORIGIN || parsed.pathname !== expected || parsed.search !== expectedSearch || parsed.hash !== "") {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse artifact destination is not the documented public API endpoint.");
  }
}

function hasJsonContentType(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.trim();
  return contentType !== undefined && /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/iu.test(contentType);
}

async function boundedResponseText(response: Response, maximumBytes: number): Promise<string> {
  const header = response.headers.get("content-length");
  if (header !== null && /^[0-9]+$/u.test(header) && Number(header) > maximumBytes) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse returned an oversized public form response.");
  }
  if (response.body === null) return "";
  try {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse returned an oversized public form response.");
      }
      chunks.push(next.value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse public form response could not be read safely.");
  }
}

/**
 * Fetch only the documented credential-free GET endpoint. The request has no
 * Authorization header, cookies, redirect following, proxy configuration, or retries.
 */
export async function fetchGreenhouseFormSchema(
  boardToken: string,
  jobId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<unknown> {
  const endpoint = greenhouseFormEndpoint(boardToken, jobId);
  assertTrustedGreenhouseEndpoint(endpoint, boardToken, jobId, true);
  let response: Response;
  try {
    response = await fetchImplementation(endpoint, {
      headers: {
        Accept: "application/json",
        "User-Agent": "CareerOps/0.1 (public Greenhouse form inspection only)",
      },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Could not reach Greenhouse's public form endpoint.");
  }
  if (!response.ok || response.redirected || response.status >= 300 && response.status < 400) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse's public form endpoint did not return a usable response.", {
      statusClass: `${Math.floor(response.status / 100)}xx`,
    });
  }
  if (!hasJsonContentType(response)) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse's public form endpoint did not return JSON.");
  }
  const text = await boundedResponseText(response, MAX_FORM_RESPONSE_BYTES);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse returned an unreadable public form response.");
  }
}

function formSchemaValue(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const schema: JsonRecord = {};
  for (const name of ["questions", "location_questions", "compliance", "demographic_questions", "data_compliance"]) {
    if (Object.hasOwn(payload, name)) schema[name] = payload[name];
  }
  return schema;
}

function publicJobDetailHash(payload: unknown): string {
  if (!isRecord(payload)) return hashJson(payload);
  const detail: JsonRecord = {};
  for (const [name, value] of Object.entries(payload)) {
    if (!["questions", "location_questions", "compliance", "demographic_questions", "data_compliance"].includes(name)) {
      detail[name] = value;
    }
  }
  return hashJson(detail);
}

function publicContentText(value: unknown): string | undefined {
  return typeof value === "string" ? htmlToText(value) : undefined;
}

/**
 * The public detail GET is current data, not proof that its same numeric ID is
 * still the role that the candidate reviewed. Bind the high-signal title and,
 * when both endpoints provide it, text-only content before storing a form.
 */
function assertCurrentDetailMatchesSnapshot(snapshot: JobSnapshot, detail: unknown): void {
  if (!isRecord(detail) || stringValue(detail.title) !== snapshot.job.title) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "The current Greenhouse job detail no longer matches the reviewed job snapshot; research and review it again before form inspection.");
  }
  const rawContent = isRecord(snapshot.raw) ? publicContentText(snapshot.raw.content) : undefined;
  const detailContent = publicContentText(detail.content);
  if (rawContent !== undefined && detailContent !== undefined && rawContent !== detailContent) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "The current Greenhouse job detail no longer matches the reviewed job snapshot; research and review it again before form inspection.");
  }
}

function categoryForLabel(label: string): string | undefined {
  return SENSITIVE_LABEL_RULES.find(({ expression }) => expression.test(label))?.category;
}

function expectedLabelsForFields(fieldNames: string[]): Set<string> {
  const names = new Set(fieldNames);
  if (names.has("first_name")) return new Set(["first name"]);
  if (names.has("last_name")) return new Set(["last name"]);
  if (names.has("email")) return new Set(["email"]);
  if (names.has("phone")) return new Set(["phone", "phone number"]);
  if (names.has("resume") || names.has("resume_text")) return new Set(["resume", "resume cv", "resume/cv"]);
  if (names.has("cover_letter") || names.has("cover_letter_text")) return new Set(["cover letter", "cover letter optional"]);
  if (names.has("mapped_url_token")) return new Set(["how did you hear about us", "source"]);
  return new Set();
}

function isRecognizedField(name: string, type: string): boolean {
  if (SUPPORTED_ANSWER_NAMES.has(name)) return type === "input_text" || name === "mapped_url_token" && type === "input_hidden";
  if (SUPPORTED_ATTACHMENT_NAMES.has(name as GreenhouseAttachmentName)) return type === "input_file";
  return (name === "resume_text" || name === "cover_letter_text") && type === "textarea";
}

const QUESTION_PROPERTIES = new Set(["label", "required", "fields"]);
const QUESTION_FIELD_PROPERTIES = new Set(["name", "type", "values"]);
const KNOWN_FORM_SECTIONS = new Set(["questions", "location_questions", "compliance", "demographic_questions", "data_compliance"]);

function hasUnexpectedProperties(record: JsonRecord, allowed: Set<string>): boolean {
  return Object.keys(record).some((name) => !allowed.has(name));
}

/**
 * Do not make an allow-list for arbitrary job-detail attributes, but stop when
 * an unrecognized top-level value clearly introduces another form/question
 * surface. That prevents new provider sections from being silently ignored.
 */
function looksLikeQuestionBearingSection(name: string, value: unknown): boolean {
  if (/\b(?:questions?|forms?|compliance|demographics?|consent|surveys?|eeo|screening)\b/iu.test(normalizeText(name))) {
    return true;
  }
  if (isRecord(value) && Array.isArray(value.questions)) return true;
  return Array.isArray(value) && value.some((item) => isRecord(item) && (Array.isArray(item.fields) || Array.isArray(item.questions)));
}

/**
 * Strict, deterministic form screening. It never asks a model to classify a
 * question and fails closed for custom, localized, free-form, EEO, or unknown input.
 */
export function assessGreenhouseFormSafety(payload: unknown): GreenhouseFormSafetyAnalysis {
  const categories: string[] = [];
  const fields: GreenhouseFormField[] = [];
  const requiredGroups: GreenhouseRequiredGroup[] = [];
  if (!isRecord(payload)) {
    return { status: "manual-required", categories: ["malformed-schema"], fieldCount: 0, requiredFieldCount: 0, fields, requiredGroups };
  }

  const questions = payload.questions;
  if (!Array.isArray(questions)) {
    categories.push("malformed-schema");
  }
  for (const [name, value] of Object.entries(payload)) {
    if (!KNOWN_FORM_SECTIONS.has(name) && looksLikeQuestionBearingSection(name, value)) {
      categories.push("unknown-question-section");
    }
  }
  for (const protectedSection of ["compliance", "demographic_questions", "data_compliance"]) {
    const value = payload[protectedSection];
    if (value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0)) {
      categories.push(protectedSection === "compliance" ? "eeo-or-compliance" : protectedSection === "demographic_questions" ? "demographic" : "data-compliance");
    }
  }
  if (Array.isArray(payload.location_questions) && payload.location_questions.length > 0) {
    categories.push("location-or-geocoding");
  } else if (payload.location_questions !== undefined && payload.location_questions !== null && !Array.isArray(payload.location_questions)) {
    categories.push("malformed-schema");
  }

  if (Array.isArray(questions)) {
    for (const [questionIndex, rawQuestion] of questions.entries()) {
      if (!isRecord(rawQuestion)) {
        categories.push("malformed-schema");
        continue;
      }
      if (hasUnexpectedProperties(rawQuestion, QUESTION_PROPERTIES)) categories.push("unknown-question-property");
      const label = stringValue(rawQuestion.label);
      const requiredValue = rawQuestion.required;
      const required = requiredValue === true;
      if (typeof requiredValue !== "boolean") categories.push("malformed-schema");
      if (label === undefined) categories.push("unrecognized-label");
      const sensitiveCategory = label === undefined ? undefined : categoryForLabel(label);
      if (sensitiveCategory !== undefined) categories.push(sensitiveCategory);
      const rawFields = rawQuestion.fields;
      if (!Array.isArray(rawFields) || rawFields.length === 0) {
        categories.push("malformed-schema");
        continue;
      }
      const fieldNames: string[] = [];
      for (const rawField of rawFields) {
        if (!isRecord(rawField)) {
          categories.push("malformed-schema");
          continue;
        }
        if (hasUnexpectedProperties(rawField, QUESTION_FIELD_PROPERTIES)) categories.push("unknown-question-property");
        if (rawField.values !== undefined && (!Array.isArray(rawField.values) || rawField.values.length > 0)) {
          categories.push("unknown-question-property");
        }
        const name = stringValue(rawField.name);
        const type = stringValue(rawField.type);
        if (name === undefined || type === undefined || !/^[a-zA-Z0-9_[\]]{1,100}$/u.test(name)) {
          categories.push("malformed-schema");
          continue;
        }
        fieldNames.push(name);
        fields.push({ name, type, required, questionIndex });
        if (!SUPPORTED_FIELD_TYPES.has(type)) categories.push("unknown-field-type");
        if (!isRecognizedField(name, type)) categories.push("unrecognized-field");
      }
      if (fieldNames.length === 0) continue;
      const expectedLabels = expectedLabelsForFields(fieldNames);
      if (label !== undefined && (expectedLabels.size === 0 || !expectedLabels.has(normalizeText(label)))) {
        categories.push("unrecognized-label");
      }
      if (required && fieldNames.every((name) => name === "resume_text" || name === "cover_letter_text" || name === "mapped_url_token")) {
        categories.push("unsupported-required-field");
      }
      requiredGroups.push({ fieldNames: [...new Set(fieldNames)].sort(), required });
    }
  }

  const names = new Set(fields.map((field) => field.name));
  for (const requiredName of REQUIRED_GREENHOUSE_CORE_FIELDS) {
    if (!names.has(requiredName)) {
      categories.push("missing-required-core-field");
    } else if (!requiredGroups.some((group) => group.required && group.fieldNames.includes(requiredName))) {
      // Greenhouse documents these core values as mandatory even if a malformed
      // response omits the question-level required flag.
      requiredGroups.push({ fieldNames: [requiredName], required: true });
    }
  }
  const normalizedCategories = uniqueStrings(categories);
  return {
    status: normalizedCategories.length === 0 ? "preparable" : "manual-required",
    categories: normalizedCategories,
    fieldCount: fields.length,
    requiredFieldCount: requiredGroups.filter((group) => group.required).reduce((count, group) => count + group.fieldNames.length, 0),
    fields,
    requiredGroups,
  };
}

function formArtifactPath(workspace: Workspace, formSnapshotId: string): string {
  return join(workspace.submissionFormsPath, `${safeFilename(opaqueId(formSnapshotId, "form"))}.json`);
}

function manifestArtifactPath(workspace: Workspace, manifestId: string): string {
  return join(workspace.submissionManifestsPath, `${safeFilename(opaqueId(manifestId, "manifest"))}.json`);
}

function consentArtifactPath(workspace: Workspace, consentId: string): string {
  return join(workspace.submissionConsentsPath, `${safeFilename(opaqueId(consentId, "consent"))}.json`);
}

function hasPrivateFileMode(mode: number): boolean {
  return process.platform === "win32" || (mode & 0o077) === 0;
}

function sameFileIdentity(left: { dev: number; ino: number }, right: { dev: number; ino: number }): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readOnlyNoFollowFlags(): number {
  return process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW;
}

async function readBoundedHandle(handle: FileHandle, maximumBytes: number): Promise<Buffer> {
  const before = await handle.stat();
  if (!before.isFile() || before.size < 0 || before.size > maximumBytes) {
    throw new Error("unsafe local file size");
  }
  const contents = Buffer.alloc(before.size);
  let offset = 0;
  while (offset < contents.byteLength) {
    const { bytesRead } = await handle.read(contents, offset, contents.byteLength - offset, offset);
    if (bytesRead <= 0) throw new Error("short local file read");
    offset += bytesRead;
  }
  const after = await handle.stat();
  if (after.size !== before.size) throw new Error("local file changed during read");
  return contents;
}

/** Read a private workspace file through one descriptor, rejecting path replacement. */
async function readStablePrivateWorkspaceFile(
  path: string,
  maximumBytes: number,
  invalid: () => CareerOpsError,
): Promise<Buffer> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || !hasPrivateFileMode(before.mode) || before.size > maximumBytes) {
    throw invalid();
  }
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, readOnlyNoFollowFlags());
    const opened = await handle.stat();
    const current = await lstat(path);
    if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || !hasPrivateFileMode(current.mode) || !sameFileIdentity(before, opened) || !sameFileIdentity(opened, current)) {
      throw invalid();
    }
    return await readBoundedHandle(handle, maximumBytes);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readOwnedArtifact(path: string, directory: string, subject: string): Promise<unknown> {
  if (!pathIsWithin(directory, path)) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "A Greenhouse artifact path is outside its controlled workspace directory.");
  }
  try {
    const contents = await readStablePrivateWorkspaceFile(
      path,
      2 * MAX_FORM_RESPONSE_BYTES,
      () => new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "A Greenhouse artifact is not a safe regular workspace file."),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)) as unknown;
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", `The required Greenhouse ${subject} artifact is missing or unreadable.`);
  }
}

function artifactRecord(value: unknown, kind: string): JsonRecord {
  if (!isRecord(value) || value.schemaVersion !== GREENHOUSE_SUBMISSION_SCHEMA_VERSION || value.kind !== kind) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse artifact version or type is invalid.");
  }
  return value;
}

function asFormArtifact(value: unknown): GreenhouseFormSnapshotArtifact {
  const record = artifactRecord(value, "greenhouse-form-snapshot");
  const analysis = record.analysis;
  const packet = record.packet;
  if (!isRecord(analysis) || !isRecord(packet) || !isRecord(record.schema)) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse form artifact is invalid.");
  }
  const categories = analysis.categories;
  if (!Array.isArray(categories) || categories.some((category) => typeof category !== "string")) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse form artifact is invalid.");
  }
  return value as GreenhouseFormSnapshotArtifact;
}

function allNonEmptyStrings(record: JsonRecord, keys: string[]): boolean {
  return keys.every((key) => typeof record[key] === "string" && (record[key] as string).length > 0);
}

function validFrozenAttachments(value: unknown): value is Partial<Record<GreenhouseAttachmentName, FrozenGreenhouseAttachment>> {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([name, attachment]) =>
    SUPPORTED_ATTACHMENT_NAMES.has(name as GreenhouseAttachmentName) &&
    isRecord(attachment) &&
    allNonEmptyStrings(attachment, ["path", "filename", "sha256", "contentType"]) &&
    typeof attachment.size === "number" && Number.isSafeInteger(attachment.size) && attachment.size > 0 && attachment.size <= MAX_ATTACHMENT_BYTES &&
    typeof attachment.sha256 === "string" && /^[0-9a-f]{64}$/u.test(attachment.sha256),
  );
}

function asManifestArtifact(value: unknown): GreenhouseApplicationManifestArtifact {
  const record = artifactRecord(value, "greenhouse-application-manifest");
  if (!isRecord(record.packet) || !isRecord(record.profile) || !isRecord(record.form) || !isRecord(record.data)) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest is invalid.");
  }
  const data = record.data;
  if (
    !allNonEmptyStrings(record, ["manifestId", "provider", "method", "endpoint", "createdAt"]) ||
    !allNonEmptyStrings(record.packet, ["packetId", "packetHash", "jobSnapshotId", "jobContentHash"]) ||
    !allNonEmptyStrings(record.profile, ["versionId", "fingerprint"]) ||
    !allNonEmptyStrings(record.form, ["formSnapshotId", "schemaHash", "jobDetailHash"]) ||
    !isRecord(data.answers) || Object.values(data.answers).some((answer) => typeof answer !== "string") ||
    !validFrozenAttachments(data.attachments) ||
    !allNonEmptyStrings(data, ["dataHash", "requestHash"]) ||
    typeof data.fieldCount !== "number" || !Number.isInteger(data.fieldCount) || data.fieldCount < 0 ||
    typeof data.attachmentCount !== "number" || !Number.isInteger(data.attachmentCount) || data.attachmentCount < 0
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest is invalid.");
  }
  return value as GreenhouseApplicationManifestArtifact;
}

function asConsentArtifact(value: unknown): GreenhouseConsentArtifact {
  const record = artifactRecord(value, "greenhouse-single-post-consent");
  if (!isRecord(record.packet) || !isRecord(record.profile) || !isRecord(record.form) || !isRecord(record.data)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent artifact is invalid.");
  }
  if (
    !allNonEmptyStrings(record, ["consentId", "operation", "provider", "method", "endpoint", "approvalStatement", "issuedAt", "expiresAt", "nonce", "signature"]) ||
    !allNonEmptyStrings(record.packet, ["packetId", "packetHash", "jobSnapshotId", "jobContentHash"]) ||
    !allNonEmptyStrings(record.profile, ["versionId", "fingerprint"]) ||
    !allNonEmptyStrings(record.form, ["formSnapshotId", "schemaHash", "jobDetailHash"]) ||
    !allNonEmptyStrings(record.data, ["manifestId", "dataHash", "requestHash"])
  ) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent artifact is invalid.");
  }
  return value as GreenhouseConsentArtifact;
}

function assertPacketEligible(packet: ApplicationPacket, snapshot: JobSnapshot): void {
  if (
    packet.status !== "review-required-no-submission" ||
    packet.jobSnapshotId !== snapshot.id ||
    !sameJson(packet.job, snapshot.job) ||
    packet.safety.submitted !== false ||
    packet.job.source.type !== "greenhouse-public-api" ||
    snapshot.job.source.type !== "greenhouse-public-api" ||
    packet.job.country !== "US" ||
    snapshot.job.country !== "US" ||
    !packet.match.eligible
  ) {
    throw new CareerOpsError(
      "GREENHOUSE_PACKET_INELIGIBLE",
      "Only an eligible US-only Greenhouse packet can enter the local application-manifest workflow.",
    );
  }
}

function resolveGreenhousePacket(ledger: Ledger, packetId: string): { packet: ApplicationPacket; snapshot: JobSnapshot; profile: ProfileVersion; boardToken: string; jobId: string } {
  const packet = ledger.getApplicationPacket(packetId);
  if (packet === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "The requested application packet was not found.");
  }
  const snapshot = ledger.getJobSnapshotById(packet.jobSnapshotId);
  if (snapshot === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "The selected application packet no longer has its immutable job snapshot.");
  }
  assertPacketEligible(packet, snapshot);
  const source = parseGreenhouseSourceKey(snapshot.job.source.sourceKey);
  if (source === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "The selected packet does not use a valid Greenhouse public job identity.");
  }
  const profile = ledger.getProfileVersion(packet.profileVersionId);
  return { packet, snapshot, profile, boardToken: source.boardToken, jobId: source.jobId };
}

function formSnapshotRow(artifact: GreenhouseFormSnapshotArtifact): StoredGreenhouseFormSnapshot {
  return {
    id: artifact.formSnapshotId,
    packetId: artifact.packet.packetId,
    jobSnapshotId: artifact.packet.jobSnapshotId,
    boardToken: artifact.boardToken,
    jobPostId: artifact.jobPostId,
    endpoint: artifact.endpoint,
    packetHash: artifact.packet.packetHash,
    jobContentHash: artifact.packet.jobContentHash,
    jobDetailHash: artifact.jobDetailHash,
    schemaHash: artifact.schemaHash,
    policyVersion: artifact.policyVersion,
    safetyStatus: artifact.analysis.status,
    categories: artifact.analysis.categories,
    fieldCount: artifact.analysis.fieldCount,
    requiredFieldCount: artifact.analysis.requiredFieldCount,
    createdAt: artifact.createdAt,
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

async function readFormAndVerify(ledger: Ledger, workspace: Workspace, formSnapshotId: string): Promise<VerifiedForm> {
  await assertSubmissionWorkspace(workspace);
  const artifact = asFormArtifact(await readOwnedArtifact(formArtifactPath(workspace, formSnapshotId), workspace.submissionFormsPath, "form"));
  if (artifact.formSnapshotId !== formSnapshotId || artifact.provider !== GREENHOUSE_PROVIDER || artifact.policyVersion !== GREENHOUSE_FORM_POLICY_VERSION) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse form artifact does not match the requested form ID.");
  }
  assertTrustedGreenhouseEndpoint(artifact.endpoint, artifact.boardToken, artifact.jobPostId, false);
  const computedSchemaHash = hashJson(formSchemaValue(artifact.schema));
  const computedDetailHash = publicJobDetailHash(artifact.schema);
  const computedAnalysis = assessGreenhouseFormSafety(artifact.schema);
  if (
    artifact.schemaHash !== computedSchemaHash ||
    artifact.jobDetailHash !== computedDetailHash ||
    !sameJson(artifact.analysis, computedAnalysis)
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse form schema changed or its private artifact was altered.");
  }
  const row = ledger.getGreenhouseFormSnapshot(formSnapshotId);
  if (row === undefined || !sameJson(row, formSnapshotRow(artifact))) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse form artifact does not match its immutable local record.");
  }
  const resolved = resolveGreenhousePacket(ledger, artifact.packet.packetId);
  if (
    resolved.snapshot.id !== artifact.packet.jobSnapshotId ||
    resolved.snapshot.job.source.contentHash !== artifact.packet.jobContentHash ||
    hashJson(resolved.packet) !== artifact.packet.packetHash ||
    resolved.boardToken !== artifact.boardToken ||
    resolved.jobId !== artifact.jobPostId
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse packet or job snapshot does not match the inspected form.");
  }
  return { artifact, record: row, packet: resolved.packet, snapshot: resolved.snapshot, profile: resolved.profile };
}

function withoutSignature(consent: GreenhouseConsentArtifact): Omit<GreenhouseConsentArtifact, "signature"> {
  return Object.fromEntries(Object.entries(consent).filter(([key]) => key !== "signature")) as Omit<GreenhouseConsentArtifact, "signature">;
}

function hmacHex(key: Buffer, purpose: string, value: string): string {
  return createHmac("sha256", key).update(`${purpose}\u0000${value}`).digest("hex");
}

function signatureForConsent(key: Buffer, consent: Omit<GreenhouseConsentArtifact, "signature">): string {
  return hmacHex(key, "greenhouse-consent-v1", canonicalJson(consent));
}

const HMAC_HEX_PATTERN = /^[0-9a-f]{64}$/u;

function equalHmac(expected: string, actual: string): boolean {
  // Buffer.from(value, "hex") silently truncates at a non-hex character. Check
  // the complete wire representation first so appended/truncated bytes cannot
  // validate a consent signature.
  if (!HMAC_HEX_PATTERN.test(expected) || !HMAC_HEX_PATTERN.test(actual)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

async function workspaceConsentKey(workspace: Workspace): Promise<Buffer> {
  const keyPath = join(workspace.submissionsPath, CONSENT_KEY_FILE);
  if (!pathIsWithin(workspace.submissionsPath, keyPath)) {
    throw new CareerOpsError("WORKSPACE_ERROR", "Could not create the local Greenhouse consent signing key.");
  }
  let missing = false;
  try {
    const details = await lstat(keyPath);
    if (!details.isFile() || details.isSymbolicLink() || !hasPrivateFileMode(details.mode)) {
      throw new CareerOpsError("WORKSPACE_ERROR", "The local Greenhouse consent signing key is unsafe.");
    }
    const key = await readStablePrivateWorkspaceFile(
      keyPath,
      64,
      () => new CareerOpsError("WORKSPACE_ERROR", "The local Greenhouse consent signing key is unsafe."),
    );
    if (key.byteLength !== 32) throw new CareerOpsError("WORKSPACE_ERROR", "The local Greenhouse consent signing key is invalid.");
    return key;
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!missing) {
    throw new CareerOpsError("WORKSPACE_ERROR", "Could not read the local Greenhouse consent signing key.");
  }
  const key = randomBytes(32);
  try {
    await writeFile(keyPath, key, { mode: 0o600, flag: "wx" });
    return key;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new CareerOpsError("WORKSPACE_ERROR", "Could not create the local Greenhouse consent signing key.");
    }
    // Another local process won creation; read and validate its key once.
    return workspaceConsentKey(workspace);
  }
}

function containsUrl(value: string): boolean {
  return /(?:https?:\/\/|www\.)/iu.test(value);
}

function applicationDataRecord(value: unknown): ApplicationDataInput {
  if (!isRecord(value) || value.schemaVersion !== GREENHOUSE_SUBMISSION_SCHEMA_VERSION) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data must use the documented local schema version.");
  }
  const allowedRoot = new Set(["schemaVersion", "answers", "attachments"]);
  if (Object.keys(value).some((key) => !allowedRoot.has(key)) || !isRecord(value.answers)) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data contains unsupported fields.");
  }
  const answers: Record<string, string> = {};
  for (const [name, answer] of Object.entries(value.answers)) {
    if (typeof answer !== "string") {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data answers must be plain text strings.");
    }
    const clean = cleanPlainText(answer);
    if (clean.length === 0 || clean.length > 255) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data contains an empty or oversized answer.");
    }
    answers[name] = clean;
  }
  const attachments: Partial<Record<GreenhouseAttachmentName, string>> = {};
  if (value.attachments !== undefined) {
    if (!isRecord(value.attachments)) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data attachments must be an object.");
    }
    for (const [name, attachment] of Object.entries(value.attachments)) {
      if (!SUPPORTED_ATTACHMENT_NAMES.has(name as GreenhouseAttachmentName) || typeof attachment !== "string" || attachment.trim().length === 0) {
        throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data contains an unsupported attachment.");
      }
      attachments[name as GreenhouseAttachmentName] = attachment;
    }
  }
  return { answers, attachments };
}

async function readApplicationData(dataPath: string): Promise<ApplicationDataInput> {
  let file: Buffer;
  let opened: Awaited<ReturnType<typeof openExternalSubmissionFile>> | undefined;
  try {
    opened = await openExternalSubmissionFile(dataPath, "--data");
    if (opened.size > MAX_APPLICATION_DATA_BYTES) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data file is too large.");
    }
    file = await readBoundedHandle(opened.handle, MAX_APPLICATION_DATA_BYTES);
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data file could not be read.");
  } finally {
    await opened?.handle.close().catch(() => undefined);
  }
  try {
    return applicationDataRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file)) as unknown);
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data file is not valid JSON.");
  }
}

function attachmentContentType(extension: string): string | undefined {
  return {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    txt: "text/plain",
    rtf: "application/rtf",
  }[extension];
}

function validAttachmentContent(extension: string, contents: Buffer): boolean {
  if (extension === "pdf") return contents.subarray(0, 5).toString("ascii") === "%PDF-";
  if (extension === "doc") return contents.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  if (extension === "docx") return contents.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (extension === "rtf") return contents.subarray(0, 5).toString("ascii").toLowerCase() === "{\\rtf";
  if (extension !== "txt" || contents.includes(0)) return false;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
    return [...text].every((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d || (codePoint >= 0x20 && (codePoint < 0x7f || codePoint > 0x9f));
    });
  } catch {
    return false;
  }
}

async function freezeAttachment(name: GreenhouseAttachmentName, candidatePath: string): Promise<FrozenGreenhouseAttachment> {
  const label = name === "resume" ? "--resume" : "--cover-letter";
  let opened: Awaited<ReturnType<typeof openExternalSubmissionFile>> | undefined;
  let contents: Buffer;
  try {
    opened = await openExternalSubmissionFile(candidatePath, label);
    if (opened.size <= 0 || opened.size > MAX_ATTACHMENT_BYTES) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An application attachment is empty or exceeds the local safety limit.");
    }
    contents = await readBoundedHandle(opened.handle, MAX_ATTACHMENT_BYTES);
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An application attachment could not be read.");
  } finally {
    await opened?.handle.close().catch(() => undefined);
  }
  const safePath = opened?.path;
  if (safePath === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An application attachment could not be read.");
  }
  // Use a filesystem-safe basename in the frozen request metadata; never carry
  // path separators or terminal-control characters into a future multipart filename.
  const filename = safeFilename(basename(safePath));
  const extension = /\.([a-z0-9]+)$/iu.exec(filename)?.[1]?.toLowerCase();
  if (extension === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An application attachment is not an allowed non-empty PDF, Word, text, or RTF file.");
  }
  const contentType = attachmentContentType(extension);
  if (contentType === undefined || !validAttachmentContent(extension, contents)) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An application attachment is not an allowed non-empty PDF, Word, text, or RTF file.");
  }
  return {
    path: safePath,
    filename,
    sha256: createHash("sha256").update(contents).digest("hex"),
    size: contents.byteLength,
    contentType,
  };
}

function validateAnswersAgainstForm(form: GreenhouseFormSafetyAnalysis, input: ApplicationDataInput): void {
  const formFields = new Map(form.fields.map((field) => [field.name, field]));
  for (const [name, answer] of Object.entries(input.answers)) {
    const field = formFields.get(name);
    if (field === undefined || !SUPPORTED_ANSWER_NAMES.has(name)) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data contains an answer for an unsupported Greenhouse field.");
    }
    if (name === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(answer)) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data has an invalid required field.");
    }
    if ((name === "first_name" || name === "last_name" || name === "phone") && containsUrl(answer)) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data has an invalid required field.");
    }
  }
  for (const requiredName of REQUIRED_GREENHOUSE_CORE_FIELDS) {
    if (input.answers[requiredName] === undefined) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data is missing a required non-sensitive field.");
    }
  }
  for (const group of form.requiredGroups) {
    if (!group.required) continue;
    const present = group.fieldNames.some((name) => input.answers[name] !== undefined || input.attachments[name as GreenhouseAttachmentName] !== undefined);
    if (!present) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data is missing a required non-sensitive field.");
    }
  }
  for (const [name] of Object.entries(input.attachments)) {
    const field = formFields.get(name);
    if (field === undefined || field.type !== "input_file") {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Application data contains an unsupported attachment field.");
    }
  }
}

function attachmentFingerprints(attachments: Partial<Record<GreenhouseAttachmentName, FrozenGreenhouseAttachment>>): Record<string, Omit<FrozenGreenhouseAttachment, "path">> {
  const result: Record<string, Omit<FrozenGreenhouseAttachment, "path">> = {};
  for (const [name, attachment] of Object.entries(attachments)) {
    if (attachment !== undefined) {
      result[name] = {
        filename: attachment.filename,
        sha256: attachment.sha256,
        size: attachment.size,
        contentType: attachment.contentType,
      };
    }
  }
  return result;
}

function requestFingerprint(endpoint: string, answers: Record<string, string>, attachments: Partial<Record<GreenhouseAttachmentName, FrozenGreenhouseAttachment>>): string {
  return hashJson({ method: "POST", endpoint, answers, attachments: attachmentFingerprints(attachments) });
}

/** Create an inspectable private form snapshot from an existing, eligible local Greenhouse packet. */
export async function inspectGreenhouseForm(
  ledger: Ledger,
  workspace: Workspace,
  packetId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<{
  formSnapshotId: string;
  safetyStatus: GreenhouseFormSafetyAnalysis["status"];
  fieldCount: number;
  requiredFieldCount: number;
  requiredFieldNames: string[];
  requiredFieldGroups: string[][];
  fields: Array<Pick<GreenhouseFormField, "name" | "type" | "required">>;
  sensitivityCategoryCount: number;
}> {
  await assertSubmissionWorkspace(workspace);
  const resolved = resolveGreenhousePacket(ledger, packetId);
  const schema = await fetchGreenhouseFormSchema(resolved.boardToken, resolved.jobId, fetchImplementation);
  if (!isRecord(schema) || stringId(schema.id) !== resolved.jobId) {
    throw new CareerOpsError("GREENHOUSE_FORM_FETCH_FAILED", "Greenhouse form response did not match the selected job-post ID.");
  }
  assertCurrentDetailMatchesSnapshot(resolved.snapshot, schema);
  const createdAt = nowIso();
  const analysis = assessGreenhouseFormSafety(schema);
  const formSnapshotId = newId("form");
  const artifact: GreenhouseFormSnapshotArtifact = {
    schemaVersion: GREENHOUSE_SUBMISSION_SCHEMA_VERSION,
    kind: "greenhouse-form-snapshot",
    formSnapshotId,
    createdAt,
    provider: GREENHOUSE_PROVIDER,
    endpoint: greenhouseSubmitEndpoint(resolved.boardToken, resolved.jobId),
    boardToken: resolved.boardToken,
    jobPostId: resolved.jobId,
    packet: {
      packetId: resolved.packet.packetId,
      packetHash: hashJson(resolved.packet),
      jobSnapshotId: resolved.snapshot.id,
      jobContentHash: resolved.snapshot.job.source.contentHash,
    },
    jobDetailHash: publicJobDetailHash(schema),
    schemaHash: hashJson(formSchemaValue(schema)),
    policyVersion: GREENHOUSE_FORM_POLICY_VERSION,
    analysis,
    schema,
  };
  const transaction = new SubmissionArtifactTransaction();
  try {
    await transaction.stage(formArtifactPath(workspace, formSnapshotId), `${JSON.stringify(artifact, null, 2)}\n`);
    await transaction.promote();
    ledger.createGreenhouseFormSnapshot(formSnapshotRow(artifact));
  } catch (cause) {
    await transaction.rollback();
    throw cause;
  }
  return {
    formSnapshotId,
    safetyStatus: analysis.status,
    fieldCount: analysis.fieldCount,
    requiredFieldCount: analysis.requiredFieldCount,
    requiredFieldNames: [...new Set(analysis.requiredGroups.filter((group) => group.required).flatMap((group) => group.fieldNames))].sort(),
    requiredFieldGroups: analysis.requiredGroups.filter((group) => group.required).map((group) => group.fieldNames),
    fields: analysis.fields.map(({ name, type, required }) => ({ name, type, required })),
    sensitivityCategoryCount: analysis.categories.length,
  };
}

/**
 * Re-fetch and compare a public form before any hypothetical future dispatch.
 * This helper has no access to answers or attachments and uses the same pinned
 * anonymous GET as inspect; production Greenhouse send remains disabled.
 */
export async function revalidateGreenhouseForm(
  ledger: Ledger,
  workspace: Workspace,
  formSnapshotId: string,
  fetchImplementation: typeof fetch = fetch,
): Promise<{ formSnapshotId: string; schemaMatches: true; jobDetailMatches: true }> {
  const form = await readFormAndVerify(ledger, workspace, opaqueId(formSnapshotId, "form"));
  const current = await fetchGreenhouseFormSchema(form.artifact.boardToken, form.artifact.jobPostId, fetchImplementation);
  if (
    !isRecord(current) ||
    stringId(current.id) !== form.artifact.jobPostId ||
    hashJson(formSchemaValue(current)) !== form.artifact.schemaHash ||
    publicJobDetailHash(current) !== form.artifact.jobDetailHash ||
    !sameJson(assessGreenhouseFormSafety(current), form.artifact.analysis)
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "The current public Greenhouse job or form schema no longer matches the immutable inspected form.");
  }
  return { formSnapshotId: form.artifact.formSnapshotId, schemaMatches: true, jobDetailMatches: true };
}

/** Freeze validated private application data into a 0600 manifest; no network request occurs here. */
export async function prepareGreenhouseManifest(
  ledger: Ledger,
  workspace: Workspace,
  formSnapshotId: string,
  dataPath: string,
): Promise<{ manifestId: string; formSnapshotId: string; fieldCount: number; attachmentCount: number }> {
  const form = await readFormAndVerify(ledger, workspace, opaqueId(formSnapshotId, "form"));
  if (form.artifact.analysis.status !== "preparable") {
    throw new CareerOpsError("GREENHOUSE_FORM_UNSUPPORTED", "This Greenhouse form requires manual handling under CareerOps' strict sensitive-question policy.", {
      sensitivityCategoryCount: form.artifact.analysis.categories.length,
    });
  }
  const input = await readApplicationData(dataPath);
  validateAnswersAgainstForm(form.artifact.analysis, input);
  const attachments: Partial<Record<GreenhouseAttachmentName, FrozenGreenhouseAttachment>> = {};
  for (const name of SUPPORTED_ATTACHMENT_NAMES) {
    const candidatePath = input.attachments[name];
    if (candidatePath !== undefined) attachments[name] = await freezeAttachment(name, candidatePath);
  }
  const dataHash = hashJson({ answers: input.answers, attachments: attachmentFingerprints(attachments) });
  const requestHash = requestFingerprint(form.artifact.endpoint, input.answers, attachments);
  const manifestId = newId("manifest");
  const createdAt = nowIso();
  const artifact: GreenhouseApplicationManifestArtifact = {
    schemaVersion: GREENHOUSE_SUBMISSION_SCHEMA_VERSION,
    kind: "greenhouse-application-manifest",
    manifestId,
    createdAt,
    provider: GREENHOUSE_PROVIDER,
    method: "POST",
    endpoint: form.artifact.endpoint,
    packet: form.artifact.packet,
    profile: { versionId: form.profile.id, fingerprint: form.profile.fingerprint },
    form: {
      formSnapshotId: form.artifact.formSnapshotId,
      schemaHash: form.artifact.schemaHash,
      jobDetailHash: form.artifact.jobDetailHash,
    },
    data: {
      answers: input.answers,
      attachments,
      dataHash,
      requestHash,
      fieldCount: Object.keys(input.answers).length,
      attachmentCount: Object.keys(attachments).length,
    },
  };
  const key = await workspaceConsentKey(workspace);
  const transaction = new SubmissionArtifactTransaction();
  try {
    await transaction.stage(manifestArtifactPath(workspace, manifestId), `${JSON.stringify(artifact, null, 2)}\n`);
    await transaction.promote();
    ledger.createGreenhouseManifest({
      id: manifestId,
      formSnapshotId: form.artifact.formSnapshotId,
      packetId: form.packet.packetId,
      profileVersionId: form.profile.id,
      profileReference: hmacHex(key, "profile", form.profile.fingerprint),
      dataReference: hmacHex(key, "data", dataHash),
      requestReference: hmacHex(key, "request", requestHash),
      fieldCount: artifact.data.fieldCount,
      attachmentCount: artifact.data.attachmentCount,
      createdAt,
    });
  } catch (cause) {
    await transaction.rollback();
    throw cause;
  }
  return {
    manifestId,
    formSnapshotId: form.artifact.formSnapshotId,
    fieldCount: artifact.data.fieldCount,
    attachmentCount: artifact.data.attachmentCount,
  };
}

export function greenhouseConsentStatement(manifestId: string): string {
  return `I APPROVE ONE GREENHOUSE APPLICATION FOR ${opaqueId(manifestId, "manifest")}`;
}

/** A separate, unmistakable phrase is required if a future provider gains a safe dispatch contract. */
export function greenhouseSendStatement(consentId: string): string {
  return `SEND ONE GREENHOUSE APPLICATION ${opaqueId(consentId, "consent")}`;
}

function parseExpiry(expiresIn: string, now: Date): string {
  const matched = /^([1-9][0-9]?)m$/u.exec(expiresIn);
  if (matched?.[1] === undefined) {
    throw new CareerOpsError("INVALID_ARGUMENT", "--expires-in must be a whole number of minutes from 1m through 30m.");
  }
  const amount = Number(matched[1]);
  if (amount > 30) {
    throw new CareerOpsError("INVALID_ARGUMENT", "Greenhouse consent can last no more than 30 minutes.");
  }
  return new Date(now.getTime() + amount * 60_000).toISOString();
}

async function verifyManifest(ledger: Ledger, workspace: Workspace, manifestId: string): Promise<VerifiedManifest> {
  await assertSubmissionWorkspace(workspace);
  const artifact = asManifestArtifact(await readOwnedArtifact(manifestArtifactPath(workspace, manifestId), workspace.submissionManifestsPath, "application manifest"));
  if (artifact.manifestId !== manifestId || artifact.provider !== GREENHOUSE_PROVIDER || artifact.method !== "POST") {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest does not match the requested ID.");
  }
  const form = await readFormAndVerify(ledger, workspace, artifact.form.formSnapshotId);
  const ledgerManifest = ledger.getGreenhouseManifest(manifestId);
  if (ledgerManifest === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest has no immutable local record.");
  }
  if (
    artifact.endpoint !== form.artifact.endpoint ||
    !sameJson(artifact.packet, form.artifact.packet) ||
    artifact.profile.versionId !== form.profile.id ||
    artifact.profile.fingerprint !== form.profile.fingerprint ||
    artifact.form.schemaHash !== form.artifact.schemaHash ||
    artifact.form.jobDetailHash !== form.artifact.jobDetailHash
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest is not bound to its inspected packet, profile, and form.");
  }
  assertTrustedGreenhouseEndpoint(artifact.endpoint, form.artifact.boardToken, form.artifact.jobPostId, false);
  const recomputedDataHash = hashJson({ answers: artifact.data.answers, attachments: attachmentFingerprints(artifact.data.attachments) });
  const recomputedRequestHash = requestFingerprint(artifact.endpoint, artifact.data.answers, artifact.data.attachments);
  if (
    artifact.data.dataHash !== recomputedDataHash ||
    artifact.data.requestHash !== recomputedRequestHash ||
    artifact.data.fieldCount !== Object.keys(artifact.data.answers).length ||
    artifact.data.attachmentCount !== Object.keys(artifact.data.attachments).length
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application data changed after it was prepared.");
  }
  const key = await workspaceConsentKey(workspace);
  if (
    ledgerManifest.formSnapshotId !== form.artifact.formSnapshotId ||
    ledgerManifest.packetId !== form.packet.packetId ||
    ledgerManifest.profileVersionId !== form.profile.id ||
    ledgerManifest.profileReference !== hmacHex(key, "profile", artifact.profile.fingerprint) ||
    ledgerManifest.dataReference !== hmacHex(key, "data", artifact.data.dataHash) ||
    ledgerManifest.requestReference !== hmacHex(key, "request", artifact.data.requestHash) ||
    ledgerManifest.fieldCount !== artifact.data.fieldCount ||
    ledgerManifest.attachmentCount !== artifact.data.attachmentCount
  ) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "Greenhouse application manifest does not match its privacy-minimized local record.");
  }
  return { artifact, form };
}

export async function createGreenhouseConsent(
  ledger: Ledger,
  workspace: Workspace,
  manifestId: string,
  expiresIn: string,
  approvalStatement: string,
  options: { now?: Date } = {},
): Promise<{ consentId: string; manifestId: string; expiresAt: string }> {
  const safeManifestId = opaqueId(manifestId, "manifest");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent must be created from an interactive foreground terminal.");
  }
  if (approvalStatement !== greenhouseConsentStatement(safeManifestId)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "The approval statement does not exactly approve this one Greenhouse application manifest.");
  }
  const manifest = await verifyManifest(ledger, workspace, safeManifestId);
  const now = options.now ?? new Date();
  const issuedAt = now.toISOString();
  const expiresAt = parseExpiry(expiresIn, now);
  const consentId = newId("consent");
  const key = await workspaceConsentKey(workspace);
  const unsigned: Omit<GreenhouseConsentArtifact, "signature"> = {
    schemaVersion: GREENHOUSE_SUBMISSION_SCHEMA_VERSION,
    kind: "greenhouse-single-post-consent",
    consentId,
    operation: "single-post",
    provider: GREENHOUSE_PROVIDER,
    method: "POST",
    endpoint: manifest.artifact.endpoint,
    packet: manifest.artifact.packet,
    profile: manifest.artifact.profile,
    form: manifest.artifact.form,
    data: {
      manifestId: manifest.artifact.manifestId,
      dataHash: manifest.artifact.data.dataHash,
      requestHash: manifest.artifact.data.requestHash,
    },
    approvalStatement,
    issuedAt,
    expiresAt,
    nonce: randomBytes(24).toString("hex"),
  };
  const artifact: GreenhouseConsentArtifact = { ...unsigned, signature: signatureForConsent(key, unsigned) };
  const transaction = new SubmissionArtifactTransaction();
  try {
    await transaction.stage(consentArtifactPath(workspace, consentId), `${JSON.stringify(artifact, null, 2)}\n`);
    await transaction.promote();
    ledger.createGreenhouseConsent({
      id: consentId,
      manifestId: manifest.artifact.manifestId,
      expiresAt,
      approvalReference: hmacHex(key, "approval", approvalStatement),
      createdAt: issuedAt,
    });
  } catch (cause) {
    await transaction.rollback();
    throw cause;
  }
  return { consentId, manifestId: manifest.artifact.manifestId, expiresAt };
}

async function verifyConsent(
  ledger: Ledger,
  workspace: Workspace,
  consentId: string,
  now = new Date(),
): Promise<{ artifact: GreenhouseConsentArtifact; manifest: VerifiedManifest; expired: boolean }> {
  await assertSubmissionWorkspace(workspace);
  const artifact = asConsentArtifact(await readOwnedArtifact(consentArtifactPath(workspace, consentId), workspace.submissionConsentsPath, "consent"));
  if (artifact.consentId !== consentId || artifact.provider !== GREENHOUSE_PROVIDER || artifact.operation !== "single-post" || artifact.method !== "POST") {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent artifact does not match the requested consent ID.");
  }
  const key = await workspaceConsentKey(workspace);
  if (!equalHmac(signatureForConsent(key, withoutSignature(artifact)), artifact.signature)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent artifact signature does not verify.");
  }
  const consentRecord = ledger.getGreenhouseConsent(consentId);
  if (
    consentRecord === undefined ||
    consentRecord.manifestId !== artifact.data.manifestId ||
    consentRecord.expiresAt !== artifact.expiresAt ||
    consentRecord.approvalReference !== hmacHex(key, "approval", artifact.approvalStatement)
  ) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent does not match its immutable local record.");
  }
  const manifest = await verifyManifest(ledger, workspace, artifact.data.manifestId);
  if (
    artifact.endpoint !== manifest.artifact.endpoint ||
    !sameJson(artifact.packet, manifest.artifact.packet) ||
    !sameJson(artifact.profile, manifest.artifact.profile) ||
    artifact.form.formSnapshotId !== manifest.artifact.form.formSnapshotId ||
    artifact.form.schemaHash !== manifest.artifact.form.schemaHash ||
    artifact.form.jobDetailHash !== manifest.artifact.form.jobDetailHash ||
    artifact.data.dataHash !== manifest.artifact.data.dataHash ||
    artifact.data.requestHash !== manifest.artifact.data.requestHash ||
    artifact.approvalStatement !== greenhouseConsentStatement(manifest.artifact.manifestId)
  ) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent is stale or is not bound to the exact private manifest.");
  }
  const expiry = Date.parse(artifact.expiresAt);
  if (!Number.isFinite(expiry)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "Greenhouse consent has an invalid expiry.");
  }
  return { artifact, manifest, expired: now.getTime() >= expiry };
}

/**
 * Verify the full local dispatch preconditions without opening a network request.
 * The production Greenhouse capability gate runs earlier than this because the
 * official POST has no credential-free candidate contract.
 */
export async function verifyGreenhouseConsentForDispatch(
  ledger: Ledger,
  workspace: Workspace,
  consentId: string,
  approvalStatement: string,
  now = new Date(),
): Promise<{ consentId: string; manifestId: string; targetReference: string }> {
  const safeConsentId = opaqueId(consentId, "consent");
  if (approvalStatement !== greenhouseSendStatement(safeConsentId)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "The final send approval statement does not exactly approve this one consent.");
  }
  const verified = await verifyConsent(ledger, workspace, safeConsentId, now);
  if (verified.expired) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_EXPIRED", "Greenhouse consent expired and cannot be used or renewed for this manifest.");
  }
  if (ledger.getGreenhouseAttemptByConsent(safeConsentId) !== undefined) {
    throw new CareerOpsError("GREENHOUSE_SUBMISSION_ALREADY_ATTEMPTED", "This consent already has a durable submission attempt and cannot be reused.");
  }
  const key = await workspaceConsentKey(workspace);
  // A workspace is one local candidate scope. Derive it solely from the stable
  // workspace secret, never mutable identity fields, so a corrected email/city
  // or a new profile version cannot silently claim the same role again.
  const candidateScopeReference = hmacHex(key, "candidate-scope-v1", "workspace");
  const targetReference = hmacHex(
    key,
    "target",
    canonicalJson({
      candidateScopeReference,
      boardToken: verified.manifest.form.artifact.boardToken,
      jobPostId: verified.manifest.form.artifact.jobPostId,
    }),
  );
  return {
    consentId: safeConsentId,
    manifestId: verified.manifest.artifact.manifestId,
    targetReference,
  };
}

/**
 * Durable at-most-once reservation helper for a future separately approved
 * provider transport. It performs no fetch; a caller must record an outcome
 * rather than retry after this succeeds.
 */
export async function reserveGreenhouseDispatch(
  ledger: Ledger,
  workspace: Workspace,
  consentId: string,
  approvalStatement: string,
  now = new Date(),
): Promise<{ attemptId: string; consentId: string; manifestId: string }> {
  const verified = await verifyGreenhouseConsentForDispatch(ledger, workspace, consentId, approvalStatement, now);
  const attemptId = newId("attempt");
  const createdAt = now.toISOString();
  ledger.reserveGreenhouseAttempt({
    id: attemptId,
    consentId: verified.consentId,
    manifestId: verified.manifestId,
    targetReference: verified.targetReference,
    createdAt,
  });
  return { attemptId, consentId: verified.consentId, manifestId: verified.manifestId };
}

/** Local verification/status helper. It makes no request and does not expose application data. */
export async function greenhouseConsentStatus(
  ledger: Ledger,
  workspace: Workspace,
  consentId: string,
  now = new Date(),
): Promise<{ consentId: string; manifestId: string; state: "valid" | "expired"; dispatch: "unavailable-credential-required" }> {
  const verified = await verifyConsent(ledger, workspace, opaqueId(consentId, "consent"), now);
  return {
    consentId: verified.artifact.consentId,
    manifestId: verified.artifact.data.manifestId,
    state: verified.expired ? "expired" : "valid",
    dispatch: "unavailable-credential-required",
  };
}

/** Read a durable no-PII attempt/outcome status without opening private artifacts or a network connection. */
export function greenhouseAttemptStatus(
  ledger: Ledger,
  attemptId: string,
): { attemptId: string; manifestId: string; state: "reserved" | "server-accepted" | "server-rejected" | "reconciliation-needed"; httpStatusClass?: string } {
  const attempt = ledger.getGreenhouseAttemptById(opaqueId(attemptId, "attempt"));
  if (attempt === undefined) {
    throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "The requested Greenhouse submission attempt was not found.");
  }
  const outcome = ledger.getGreenhouseOutcome(attempt.id);
  if (outcome === undefined) {
    return { attemptId: attempt.id, manifestId: attempt.manifestId, state: "reserved" };
  }
  const state = outcome.outcome === "submitted-unknown"
    ? "reconciliation-needed"
    : outcome.outcome;
  return {
    attemptId: attempt.id,
    manifestId: attempt.manifestId,
    state,
    ...(outcome.httpStatusClass === undefined ? {} : { httpStatusClass: outcome.httpStatusClass }),
  };
}

/**
 * Build the documented multipart body only from a verified frozen manifest.
 * It never transmits it; Greenhouse's documented POST needs an employer-owned
 * Job Board API key, which CareerOps deliberately never accepts or obtains.
 */
export async function buildGreenhouseMultipartBody(
  ledger: Ledger,
  workspace: Workspace,
  manifestId: string,
): Promise<{ endpoint: string; body: FormData }> {
  const verified = await verifyManifest(ledger, workspace, opaqueId(manifestId, "manifest"));
  const body = new FormData();
  for (const [name, value] of Object.entries(verified.artifact.data.answers)) {
    body.append(name, value);
  }
  for (const [name, attachment] of Object.entries(verified.artifact.data.attachments)) {
    if (attachment === undefined) continue;
    let opened: Awaited<ReturnType<typeof openExternalSubmissionFile>> | undefined;
    let contents: Buffer;
    try {
      opened = await openExternalSubmissionFile(attachment.path, name === "resume" ? "--resume" : "--cover-letter");
      // Validate the frozen size before allocation/read; a path replacement must
      // not turn multipart construction into an unbounded local read.
      if (opened.size !== attachment.size || opened.size > MAX_ATTACHMENT_BYTES) {
        throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An attachment changed after the application manifest was prepared.");
      }
      contents = await readBoundedHandle(opened.handle, attachment.size);
    } catch (cause) {
      if (cause instanceof CareerOpsError) throw cause;
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An attachment could not be read safely after the application manifest was prepared.");
    } finally {
      await opened?.handle.close().catch(() => undefined);
    }
    if (
      createHash("sha256").update(contents).digest("hex") !== attachment.sha256 ||
      !validAttachmentContent(/\.([a-z0-9]+)$/iu.exec(attachment.filename)?.[1]?.toLowerCase() ?? "", contents)
    ) {
      throw new CareerOpsError("GREENHOUSE_MANIFEST_INVALID", "An attachment changed after the application manifest was prepared.");
    }
    body.append(name, new Blob([new Uint8Array(contents)], { type: attachment.contentType }), attachment.filename);
  }
  return { endpoint: verified.artifact.endpoint, body };
}

/**
 * There is intentionally no credentialed POST implementation. The official
 * Job Board API requires an employer secret via Basic Auth; accepting, reading,
 * or inventing that credential would violate CareerOps' local candidate safety boundary.
 */
export async function sendGreenhouseApplication(
  ledger: Ledger,
  workspace: Workspace,
  consentId: string,
  approvalStatement: string,
): Promise<never> {
  // Intentionally avoid loading any private artifact before the provider capability gate.
  if (approvalStatement !== greenhouseSendStatement(consentId)) {
    throw new CareerOpsError("GREENHOUSE_CONSENT_INVALID", "The final send approval statement does not exactly approve this one consent.");
  }
  void ledger;
  void workspace;
  throw new CareerOpsError(
    "GREENHOUSE_SUBMISSION_DISABLED",
    "CareerOps did not send this application. Greenhouse's documented application POST requires an employer-owned Job Board API key, and CareerOps does not collect, read, or use credentials. No network request was made.",
  );
}
