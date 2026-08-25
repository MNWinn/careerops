import { isIP } from "node:net";

import { CareerOpsError } from "./errors.js";
import { cleanPlainText, normalizeText } from "./utils.js";

const SAFE_STORED_QUERY_KEYS = new Set(["gh_jid", "job", "job_id", "jobid", "jid", "opening", "opening_id", "req_id", "reqid"]);
const SENSITIVE_QUERY_KEY = /(?:auth|bearer|candidate|contact|credential|cookie|email|mail|pass(?:word)?|resume|secret|session|signature|token|api[_-]?key|client[_-]?id|user(?:name)?|phone|ssn)/iu;
const SENSITIVE_QUERY_VALUE = /(?:\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:bearer|basic)\s+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN)/iu;

function assertNoSensitiveQuery(url: URL): void {
  for (const [key, value] of url.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEY.test(key) || SENSITIVE_QUERY_VALUE.test(value)) {
      throw new CareerOpsError(
        "URL_SAFETY_REJECTED",
        "URLs containing credential-like or personal query parameters are not accepted.",
        { parameter: cleanPlainText(key).slice(0, 80) },
      );
    }
  }
}

/** Parse only public-facing HTTP URLs; network reachability is checked separately. */
export function parseSafeHttpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new CareerOpsError("INVALID_URL", "Expected a valid http(s) URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CareerOpsError("INVALID_URL", "Only http(s) URLs are supported.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new CareerOpsError("URL_SAFETY_REJECTED", "URLs with embedded credentials are not accepted.");
  }
  assertNoSensitiveQuery(url);
  url.hash = "";
  return url;
}

/**
 * Persist only a stable public routing query allowlist. Unknown query parameters
 * are intentionally discarded so tracking or accidental personal data is not
 * retained in the ledger, packet, or archive.
 */
export function canonicalStoredHttpUrl(input: string | URL): string {
  const url = typeof input === "string" ? parseSafeHttpUrl(input) : parseSafeHttpUrl(input.toString());
  const retained = new URLSearchParams();
  for (const [key, value] of url.searchParams.entries()) {
    if (SAFE_STORED_QUERY_KEYS.has(normalizeText(key).replace(/\s+/gu, "_"))) {
      retained.append(key, value);
    }
  }
  url.search = retained.toString();
  url.hash = "";
  return url.toString();
}

/** Validate a stored listing source without permitting local/private literal endpoints in packets. */
export function canonicalPublicSourceUrl(input: string | URL): string {
  const stored = canonicalStoredHttpUrl(input);
  const host = new URL(stored).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    isIP(host) !== 0 ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new CareerOpsError("URL_SAFETY_REJECTED", "Listing source URLs must use a public hostname.");
  }
  return stored;
}

export function isSupportedTextContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "text/html" ||
    mediaType === "application/xhtml+xml" ||
    mediaType === "application/json" ||
    mediaType === "application/ld+json" ||
    mediaType === "text/plain";
}
