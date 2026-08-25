import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import type { NormalizedJob } from "./domain.js";
import { CareerOpsError } from "./errors.js";
import { extractSkills, htmlToText } from "./jobs.js";
import { assessLocation } from "./location.js";
import { canonicalStoredHttpUrl, isSupportedTextContentType, parseSafeHttpUrl } from "./url-safety.js";
import { cleanPlainText, hashText, normalizeText, nowIso, truncate, uniqueStrings } from "./utils.js";

const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_REDIRECTS = 3;

export interface GenericUrlIngest {
  job: NormalizedJob;
  raw: Record<string, unknown>;
}

interface StructuredJobPosting {
  title?: string;
  company?: string;
  description?: string;
  location?: string;
  country?: string;
  employmentType?: string;
  salaryMinUsd?: number;
  skills: string[];
}

function isPrivateIpv4(address: string): boolean {
  const pieces = address.split(".").map(Number);
  const [a = 0, b = 0] = pieces;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 2 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0) ||
    a >= 224
  );
}

function parseIpv6(address: string): bigint | undefined {
  let normalized = address.toLowerCase();
  const embeddedIpv4 = /:(\d+\.\d+\.\d+\.\d+)$/u.exec(normalized)?.[1];
  if (embeddedIpv4 !== undefined) {
    if (isIP(embeddedIpv4) !== 4) return undefined;
    const octets = embeddedIpv4.split(".").map(Number);
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    normalized = `${normalized.slice(0, -embeddedIpv4.length)}${high.toString(16)}:${low.toString(16)}`;
  }
  const doubleColon = normalized.indexOf("::");
  const left = doubleColon === -1 ? normalized.split(":") : normalized.slice(0, doubleColon).split(":").filter(Boolean);
  const right = doubleColon === -1 ? [] : normalized.slice(doubleColon + 2).split(":").filter(Boolean);
  if (doubleColon === -1 && left.length !== 8) return undefined;
  if (doubleColon !== -1 && left.length + right.length >= 8) return undefined;
  const pieces = doubleColon === -1 ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (pieces.length !== 8 || pieces.some((piece) => !/^[0-9a-f]{1,4}$/u.test(piece))) return undefined;
  return pieces.reduce((value, piece) => (value << 16n) | BigInt(`0x${piece}`), 0n);
}

function ipv6InCidr(value: bigint, network: bigint, prefixLength: number): boolean {
  const shift = 128n - BigInt(prefixLength);
  return (value >> shift) === (network >> shift);
}

function mappedIpv4(value: bigint): string | undefined {
  const mappedPrefix = 0xffffn;
  if ((value >> 32n) !== mappedPrefix && (value >> 32n) !== 0n) return undefined;
  const octets = [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn));
  return octets.join(".");
}

/** Reject non-public IPv4, IPv6, mapped IPv4, loopback, ULA, link-local, and multicast ranges. */
export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (isIP(normalized) === 4) {
    return isPrivateIpv4(normalized);
  }
  if (isIP(normalized) !== 6) return true;
  const parsed = parseIpv6(normalized);
  if (parsed === undefined) return true;
  const embedded = mappedIpv4(parsed);
  if (embedded !== undefined) return isPrivateIpv4(embedded);
  return (
    parsed === 0n ||
    parsed === 1n ||
    ipv6InCidr(parsed, 0xfc00n << 112n, 7) ||
    ipv6InCidr(parsed, 0xfe80n << 112n, 10) ||
    ipv6InCidr(parsed, 0xfec0n << 112n, 10) ||
    ipv6InCidr(parsed, 0xff00n << 112n, 8) ||
    ipv6InCidr(parsed, 0x20010db8n << 96n, 32)
  );
}

function syntaxCheck(input: string): URL {
  try {
    return parseSafeHttpUrl(input);
  } catch (cause) {
    if (cause instanceof CareerOpsError) throw cause;
    throw new CareerOpsError("INVALID_URL", "apply expects a valid http(s) URL or a previously researched job name.");
  }
}

async function assertPublicNetworkTarget(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new CareerOpsError("URL_SAFETY_REJECTED", "Local and internal network URLs are not fetched.", {
      hostname: host,
    });
  }

  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) {
      throw new CareerOpsError("URL_SAFETY_REJECTED", "Private, loopback, and link-local IP URLs are not fetched.", {
        hostname: host,
      });
    }
    return;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (cause) {
    throw new CareerOpsError("URL_SAFETY_REJECTED", "The job URL host could not be resolved safely.", {
      hostname: host,
      cause: cause instanceof Error ? cause.message : "DNS lookup failed",
    });
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new CareerOpsError("URL_SAFETY_REJECTED", "The job URL resolves to a non-public network address.", {
      hostname: host,
    });
  }
}

async function safeUrl(input: string): Promise<URL> {
  const url = syntaxCheck(input);
  await assertPublicNetworkTarget(url);
  return url;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body is already unusable; the caller is returning a controlled error.
  }
}

async function readLimitedBody(response: Response): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > MAX_RESPONSE_BYTES) {
    throw new CareerOpsError("URL_FETCH_FAILED", "Job URL response exceeds the 1 MB safety limit.");
  }
  if (response.body === null) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) {
        break;
      }
      byteLength += item.value.byteLength;
      if (byteLength > MAX_RESPONSE_BYTES) {
        throw new CareerOpsError("URL_FETCH_FAILED", "Job URL response exceeds the 1 MB safety limit.");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function fetchPublicDocument(input: string): Promise<{ finalUrl: URL; contentType: string; body: string }> {
  let current = await safeUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    let response: Response;
    try {
      response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: {
          Accept: "text/html, application/ld+json, application/json, text/plain;q=0.8",
          "User-Agent": "CareerOps/0.1 (metadata-only job review)",
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch (cause) {
      throw new CareerOpsError("URL_FETCH_FAILED", "Could not retrieve the requested job URL.", {
        hostname: current.hostname,
        cause: cause instanceof Error ? cause.message : "network error",
      });
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null) {
        await cancelBody(response);
        throw new CareerOpsError("URL_FETCH_FAILED", "Job URL redirected without a destination.");
      }
      if (redirects === MAX_REDIRECTS) {
        await cancelBody(response);
        throw new CareerOpsError("URL_FETCH_FAILED", "Job URL exceeded the redirect safety limit.");
      }
      await cancelBody(response);
      current = await safeUrl(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      await cancelBody(response);
      throw new CareerOpsError("URL_FETCH_FAILED", "Job URL did not return a successful response.", {
        status: response.status,
        hostname: current.hostname,
      });
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!isSupportedTextContentType(contentType)) {
      await cancelBody(response);
      throw new CareerOpsError(
        "URL_CONTENT_UNSUPPORTED",
        "Job URL returned unsupported content; CareerOps only ingests HTML, JSON, or plain text metadata.",
        { contentType: cleanPlainText(contentType || "unknown") },
      );
    }
    return {
      finalUrl: current,
      contentType,
      body: await readLimitedBody(response),
    };
  }
  throw new CareerOpsError("URL_FETCH_FAILED", "Job URL could not be retrieved.");
}

function attribute(tag: string, name: string): string | undefined {
  const quoted = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "iu").exec(tag);
  if (quoted?.[2] !== undefined) {
    return quoted[2].trim();
  }
  const unquoted = new RegExp(`\\b${name}\\s*=\\s*([^\\s>]+)`, "iu").exec(tag);
  return unquoted?.[1]?.trim();
}

function metaContent(html: string, property: string): string | undefined {
  const tags = html.match(/<meta\b[^>]*>/giu) ?? [];
  for (const tag of tags) {
    const key = attribute(tag, "name") ?? attribute(tag, "property");
    if (key?.toLowerCase() === property.toLowerCase()) {
      const content = attribute(tag, "content");
      if (content !== undefined && content.length > 0) {
        return htmlToText(content);
      }
    }
  }
  return undefined;
}

function pageTitle(html: string): string | undefined {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  return match?.[1] === undefined ? undefined : htmlToText(match[1]);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = cleanPlainText(value);
  return cleaned.length > 0 ? cleaned : undefined;
}

function hasJobPostingType(value: unknown): boolean {
  const values = Array.isArray(value) ? value : [value];
  return values.some((item) => typeof item === "string" && normalizeText(item) === "jobposting");
}

function findJobPosting(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = asRecord(value);
  if (record === undefined) return undefined;
  if (hasJobPostingType(record["@type"])) return record;
  const graph = record["@graph"];
  if (graph !== undefined) {
    const found = findJobPosting(graph);
    if (found !== undefined) return found;
  }
  return undefined;
}

function jsonLdPostings(html: string): Record<string, unknown> | undefined {
  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu);
  for (const match of scripts) {
    const openingAttributes = match[1] ?? "";
    if (!/\btype\s*=\s*(["'])?application\/ld\+json\1?/iu.test(openingAttributes)) {
      continue;
    }
    const content = match[2] ?? "";
    try {
      const found = findJobPosting(JSON.parse(content) as unknown);
      if (found !== undefined) return found;
    } catch {
      // A malformed JSON-LD block is ignored; another block or page metadata may remain useful.
    }
  }
  return undefined;
}

function structuredLocation(value: unknown): { location?: string; country?: string } {
  const entries = Array.isArray(value) ? value : [value];
  const fragments: string[] = [];
  let country: string | undefined;
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === undefined) continue;
    const address = asRecord(record.address) ?? record;
    const fields = [textValue(address.addressLocality), textValue(address.addressRegion), textValue(address.addressCountry)].filter(
      (field): field is string => field !== undefined,
    );
    if (fields.length > 0) fragments.push(fields.join(", "));
    country ??= textValue(address.addressCountry);
  }
  return {
    ...(fragments.length === 0 ? {} : { location: uniqueStrings(fragments).join(" / ") }),
    ...(country === undefined ? {} : { country }),
  };
}

function structuredSkills(value: unknown): string[] {
  if (typeof value === "string") {
    return uniqueStrings(value.split(/[,;/\n]/u));
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return uniqueStrings(value);
  }
  return [];
}

function structuredSalary(value: unknown): number | undefined {
  const salary = asRecord(value);
  const salaryValue = salary === undefined ? undefined : asRecord(salary.value);
  const currency = textValue(salary?.currency)?.toUpperCase();
  const unit = normalizeText(textValue(salaryValue?.unitText ?? salary?.unitText) ?? "");
  const minimum = salaryValue?.minValue ?? salaryValue?.value;
  const annualUnits = new Set(["year", "yearly", "annual", "per year"]);
  if (currency !== "USD" || !annualUnits.has(unit)) {
    return undefined;
  }
  return typeof minimum === "number" && Number.isFinite(minimum) ? minimum : undefined;
}

function structuredPosting(record: Record<string, unknown> | undefined): StructuredJobPosting {
  if (record === undefined) return { skills: [] };
  const organization = asRecord(record.hiringOrganization);
  const location = structuredLocation(record.jobLocation);
  const title = textValue(record.title);
  const company = textValue(organization?.name);
  const rawDescription = textValue(record.description);
  const employment = textValue(record.employmentType);
  const salaryMinUsd = structuredSalary(record.baseSalary);
  const result: StructuredJobPosting = { skills: structuredSkills(record.skills) };
  if (title !== undefined) result.title = title;
  if (company !== undefined) result.company = company;
  if (rawDescription !== undefined) result.description = htmlToText(rawDescription);
  if (location.location !== undefined) result.location = location.location;
  if (location.country !== undefined) result.country = location.country;
  if (employment !== undefined) result.employmentType = employment;
  if (salaryMinUsd !== undefined) result.salaryMinUsd = salaryMinUsd;
  return result;
}

/** Pure extraction used by URL ingestion and contract tests; it never executes document content. */
export function extractGenericJobDocument(
  finalUrl: string,
  body: string,
  contentType: string,
  fetchedAt = nowIso(),
): GenericUrlIngest {
  const isHtml = /(?:text\/html|application\/xhtml\+xml)/iu.test(contentType);
  const isJson = /(?:application\/json|application\/ld\+json)/iu.test(contentType);
  let structured: Record<string, unknown> | undefined;
  let bodyText = "";

  if (isHtml) {
    structured = jsonLdPostings(body);
    bodyText = htmlToText(body);
  } else if (isJson) {
    try {
      structured = findJobPosting(JSON.parse(body) as unknown);
      bodyText = structured === undefined ? "" : htmlToText(textValue(structured.description) ?? "");
    } catch {
      bodyText = "";
    }
  } else if (contentType.startsWith("text/")) {
    bodyText = cleanPlainText(body);
  }

  const posting = structuredPosting(structured);
  const metaTitle = isHtml ? metaContent(body, "og:title") ?? pageTitle(body) : undefined;
  const metaDescription = isHtml ? metaContent(body, "description") ?? metaContent(body, "og:description") : undefined;
  const metaCompany = isHtml ? metaContent(body, "og:site_name") : undefined;
  const extractedDescription = posting.description ?? (bodyText.length >= 700 ? bodyText : metaDescription ?? bodyText);
  const detailed =
    (posting.description !== undefined && posting.description.length >= 180) ||
    (bodyText.length >= 1_000 && /\b(responsibilit|qualification|requirement|experience)\w*/iu.test(bodyText));
  const storedUrl = canonicalStoredHttpUrl(finalUrl);
  const parsedUrl = new URL(storedUrl);
  const location = cleanPlainText(posting.location ?? "Not stated") || "Not stated";
  const assessment = assessLocation(location, posting.country);
  const sourceKey = `generic:${hashText(storedUrl).slice(0, 32)}`;
  const description = truncate(cleanPlainText(extractedDescription ?? ""), 20_000);
  const skills = uniqueStrings([...posting.skills, ...extractSkills(`${posting.title ?? ""} ${description}`)]);

  const job: NormalizedJob = {
    id: sourceKey,
    title: cleanPlainText(posting.title ?? metaTitle ?? "Role details unavailable") || "Role details unavailable",
    company: cleanPlainText(posting.company ?? metaCompany ?? parsedUrl.hostname) || parsedUrl.hostname,
    location,
    country: assessment.country,
    ...(assessment.usState === undefined ? {} : { usState: assessment.usState }),
    url: storedUrl,
    description,
    skills,
    remote: /\bremote\b/iu.test(`${location} ${description}`),
    sponsorship: "not-specified",
    source: {
      type: "generic-url",
      sourceUrl: storedUrl,
      sourceKey,
      fetchedAt,
      freshness: "live-url",
      contentHash: hashText(body),
      detailed,
      contentType: contentType || "unknown",
    },
  };
  if (posting.employmentType !== undefined) job.employmentType = posting.employmentType;
  if (posting.salaryMinUsd !== undefined) job.salaryMinUsd = posting.salaryMinUsd;

  return {
    job,
    raw: {
      finalUrl: storedUrl,
      contentType: contentType || "unknown",
      byteLength: Buffer.byteLength(body, "utf8"),
      extraction: {
        jsonLdJobPosting: structured !== undefined,
        detailed,
        titleFound: job.title !== "Role details unavailable",
        descriptionLength: description.length,
      },
    },
  };
}

/** Safely retrieve one user-supplied public URL and produce a metadata-only job snapshot. */
export async function ingestGenericJobUrl(input: string): Promise<GenericUrlIngest> {
  const document = await fetchPublicDocument(input);
  return extractGenericJobDocument(document.finalUrl.toString(), document.body, document.contentType);
}
