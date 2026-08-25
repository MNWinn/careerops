import { createHash, randomUUID } from "node:crypto";
import { relative, resolve, sep } from "node:path";

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }

  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }

  return JSON.stringify(value) ?? "null";
}

export function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashJson(value: unknown): string {
  return hashText(canonicalJson(value));
}

/** Remove C0/C1 control characters and collapse whitespace before terminal-facing use. */
export function cleanPlainText(value: string): string {
  const withoutTerminalControls = [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
    })
    .join("");
  return withoutTerminalControls.replace(/\s+/gu, " ").trim();
}

export function normalizeText(value: string): string {
  return cleanPlainText(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^a-z0-9]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

export function textTokens(value: string): string[] {
  return normalizeText(value).split(" ").filter((token) => token.length > 1);
}

export function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const clean = cleanPlainText(value);
    const key = normalizeText(clean);
    if (clean.length > 0 && key.length > 0 && !seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

export function pathIsWithin(parentPath: string, childPath: string): boolean {
  const parent = resolve(parentPath);
  const child = resolve(childPath);
  const relativePath = relative(parent, child);
  return relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== "..");
}

export function truncate(value: string, maximum: number): string {
  if (value.length <= maximum) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maximum - 1)).trimEnd()}…`;
}

export function safeFilename(value: string): string {
  const compact = value.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/-+/gu, "-");
  return compact.replace(/^-|-$|\.+$/gu, "") || "careerops-record";
}

export function escapeMarkdown(value: string): string {
  return cleanPlainText(value).replace(/[\\`*_{}[\]<>()#+.!|-]/gu, "\\$&");
}

export function formatUsd(value: number | undefined): string {
  if (value === undefined) {
    return "not stated";
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}
