/** Host-owned, bounded public JSON transport for compiled connector routes. */

import { CareerOpsError } from "../errors.js";
import type { ConnectorId, ConnectorTransport, RegisteredGetRequest, UsaJobsRuntimeCredentials } from "./types.js";

// Every reviewed connector selects its own smaller response policy, while this
// transport-level ceiling prevents a registry entry from becoming unbounded.
// Five MB admits established content-rich public boards without permitting
// arbitrary large downloads.
const MAX_REGISTERED_RESPONSE_BYTES = 5_000_000;

const ALLOWED_HOSTS: Readonly<Record<ConnectorId, readonly string[]>> = {
  "greenhouse.public-board.v1": ["boards-api.greenhouse.io"],
  "lever.public-postings.v1": ["api.lever.co", "api.eu.lever.co"],
  "usajobs.public-search.v1": ["data.usajobs.gov"],
};

function hasJsonContentType(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.trim();
  return contentType !== undefined && /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/iu.test(contentType);
}

function queryHasOnly(url: URL, allowed: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const [key] of url.searchParams.entries()) {
    if (!allowed.includes(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function positiveIntegerValue(value: string | null, maximum: number): boolean {
  return value !== null && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= maximum;
}

function isExpectedStaticRoute(request: RegisteredGetRequest, url: URL): boolean {
  // `hostname` intentionally excludes a port, so require URL's default HTTPS
  // port as well before any runtime credential can be attached.
  if (url.protocol !== "https:" || url.port !== "" || url.username.length > 0 || url.password.length > 0) return false;
  if (!ALLOWED_HOSTS[request.connectorId].includes(url.hostname.toLowerCase())) return false;
  if (request.connectorId === "greenhouse.public-board.v1") {
    return /^\/v1\/boards\/[A-Za-z0-9_-]{1,100}\/jobs$/u.test(url.pathname) &&
      queryHasOnly(url, ["content"]) && url.searchParams.get("content") === "true";
  }
  if (request.connectorId === "lever.public-postings.v1") {
    return /^\/v0\/postings\/[A-Za-z0-9_-]{1,100}$/u.test(url.pathname) &&
      queryHasOnly(url, ["mode", "skip", "limit"]) &&
      url.searchParams.get("mode") === "json" &&
      /^(?:0|[1-9][0-9]*)$/u.test(url.searchParams.get("skip") ?? "") && Number(url.searchParams.get("skip")) <= 100_000 &&
      positiveIntegerValue(url.searchParams.get("limit"), 100);
  }
  return url.hostname.toLowerCase() === "data.usajobs.gov" && url.pathname === "/api/Search" &&
    queryHasOnly(url, ["WhoMayApply", "Fields", "PositionTitle", "LocationName", "RemoteIndicator", "ResultsPerPage", "Page"]) &&
    url.searchParams.get("WhoMayApply") === "Public" &&
    url.searchParams.get("Fields") === "Min" &&
    (url.searchParams.get("PositionTitle")?.length ?? 0) > 0 && (url.searchParams.get("PositionTitle")?.length ?? 0) <= 120 &&
    url.searchParams.get("LocationName") === "United States" &&
    (url.searchParams.get("RemoteIndicator") === null || url.searchParams.get("RemoteIndicator") === "true") &&
    positiveIntegerValue(url.searchParams.get("ResultsPerPage"), 500) && positiveIntegerValue(url.searchParams.get("Page"), 10_000);
}

function hasOnlyStaticHeaders(request: RegisteredGetRequest): boolean {
  const headers = new Headers(request.headers);
  const allowed = request.auth === "usajobs-runtime" ? new Set(["accept"]) : new Set(["accept", "user-agent"]);
  let safe = true;
  headers.forEach((value, name) => {
    if (!allowed.has(name.toLowerCase()) || value.length === 0 || value.length > 200) safe = false;
  });
  return safe && headers.has("accept");
}

function validateRequest(request: RegisteredGetRequest): URL {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new CareerOpsError(request.failure.code, request.failure.responseMessage, request.failure.safeDetails);
  }
  if (!isExpectedStaticRoute(request, url) || !hasOnlyStaticHeaders(request)) {
    throw new CareerOpsError(request.failure.code, request.failure.responseMessage, request.failure.safeDetails);
  }
  if (!Number.isInteger(request.maxResponseBytes) || request.maxResponseBytes < 1 || request.maxResponseBytes > MAX_REGISTERED_RESPONSE_BYTES) {
    throw new CareerOpsError(request.failure.code, request.failure.responseMessage, request.failure.safeDetails);
  }
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 60_000) {
    throw new CareerOpsError(request.failure.code, request.failure.responseMessage, request.failure.safeDetails);
  }
  return url;
}

async function readBoundedJson(response: Response, request: RegisteredGetRequest): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && /^[0-9]+$/u.test(length) && Number(length) > request.maxResponseBytes) {
    throw new CareerOpsError(request.failure.code, request.failure.oversizedMessage, request.failure.safeDetails);
  }
  if (response.body === null) {
    throw new CareerOpsError(request.failure.code, request.failure.malformedMessage, request.failure.safeDetails);
  }
  try {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > request.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CareerOpsError(request.failure.code, request.failure.oversizedMessage, request.failure.safeDetails);
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError(request.failure.code, request.failure.malformedMessage, request.failure.safeDetails);
  }
}

function redactRuntimeValues(value: unknown, runtime: UsaJobsRuntimeCredentials): unknown {
  const redactText = (text: string): string => {
    const apiKeyRedacted = text.split(runtime.apiKey).join("[redacted]");
    // Email local/domain casing is not semantically significant, so redact a
    // reflected registered User-Agent even if a provider changes its casing.
    const escapedEmail = runtime.userAgent.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return apiKeyRedacted.replace(new RegExp(escapedEmail, "giu"), "[redacted]");
  };
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((entry) => redactRuntimeValues(entry, runtime));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      redactText(key),
      redactRuntimeValues(entry, runtime),
    ]));
  }
  return value;
}

function safeRuntimeHeaders(request: RegisteredGetRequest, runtime: UsaJobsRuntimeCredentials | undefined): HeadersInit {
  const headers = new Headers(request.headers);
  if (request.auth === "none") return headers;
  if (request.connectorId !== "usajobs.public-search.v1" || runtime === undefined) {
    throw new CareerOpsError("USAJOBS_CREDENTIALS_REQUIRED", "USAJOBS is configured for runtime credentials, but they are unavailable.");
  }
  // These values exist only in this Headers instance for this one request.
  // They never enter request plans, reports, errors, audit rows, or SQLite.
  headers.set("Authorization-Key", runtime.apiKey);
  headers.set("User-Agent", runtime.userAgent);
  headers.set("Host", "data.usajobs.gov");
  return headers;
}

export interface ConnectorTransportOptions {
  fetchImplementation?: typeof fetch;
  usaJobsCredentials?: UsaJobsRuntimeCredentials;
}

/**
 * Return a transport with no access to a ledger, profile, workspace, process
 * environment, arbitrary URL, or logging facility. A connector can only call
 * its fixed, validated registered GET requests through this function.
 */
export function createConnectorTransport(options: ConnectorTransportOptions = {}): ConnectorTransport {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const usaJobsCredentials = options.usaJobsCredentials;
  let requestCount = 0;
  return {
    async getJson(request: RegisteredGetRequest): Promise<unknown> {
      validateRequest(request);
      let response: Response;
      try {
        const headers = safeRuntimeHeaders(request, usaJobsCredentials);
        // Count only after every local validation/header check has succeeded and
        // immediately before the actual outbound implementation is invoked.
        requestCount += 1;
        response = await fetchImplementation(request.url, {
          headers,
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(request.timeoutMs),
        });
      } catch (cause) {
        if (cause instanceof CareerOpsError) throw cause;
        throw new CareerOpsError(request.failure.code, request.failure.unavailableMessage, request.failure.safeDetails);
      }
      if (!response.ok || response.redirected || (response.status >= 300 && response.status < 400)) {
        throw new CareerOpsError(request.failure.code, request.failure.responseMessage, {
          ...request.failure.safeDetails,
          status: response.status,
        });
      }
      if (!hasJsonContentType(response)) {
        throw new CareerOpsError(request.failure.code, request.failure.responseMessage, request.failure.safeDetails);
      }
      const payload = await readBoundedJson(response, request);
      // An upstream could reflect request headers in JSON. Exact runtime values
      // are removed before a USAJOBS connector can normalize, hash, persist, or
      // return any response field.
      return request.auth === "usajobs-runtime" && usaJobsCredentials !== undefined
        ? redactRuntimeValues(payload, usaJobsCredentials)
        : payload;
    },
    getRequestCount(): number {
      return requestCount;
    },
  };
}

/** Bounded local delay used only between pages from the same reviewed source. */
export async function waitForConnectorInterval(milliseconds: number): Promise<void> {
  const safe = Math.max(0, Math.min(5_000, Math.floor(milliseconds)));
  if (safe === 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, safe));
}
