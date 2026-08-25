import type { CountryClassification, UsStateCode } from "./domain.js";
import { cleanPlainText, normalizeText } from "./utils.js";

export interface LocationAssessment {
  country: CountryClassification;
  usState?: UsStateCode;
}

type StateEntry = readonly [UsStateCode, string, boolean?];

const STATE_ENTRIES: readonly StateEntry[] = [
  ["AL", "Alabama"], ["AK", "Alaska"], ["AZ", "Arizona"], ["AR", "Arkansas"], ["CA", "California"],
  ["CO", "Colorado"], ["CT", "Connecticut"], ["DE", "Delaware"], ["FL", "Florida"], ["GA", "Georgia", true],
  ["HI", "Hawaii"], ["ID", "Idaho"], ["IL", "Illinois"], ["IN", "Indiana"], ["IA", "Iowa"], ["KS", "Kansas"],
  ["KY", "Kentucky"], ["LA", "Louisiana"], ["ME", "Maine"], ["MD", "Maryland"], ["MA", "Massachusetts"],
  ["MI", "Michigan"], ["MN", "Minnesota"], ["MS", "Mississippi"], ["MO", "Missouri"], ["MT", "Montana"],
  ["NE", "Nebraska"], ["NV", "Nevada"], ["NH", "New Hampshire"], ["NJ", "New Jersey"], ["NM", "New Mexico"],
  ["NY", "New York"], ["NC", "North Carolina"], ["ND", "North Dakota"], ["OH", "Ohio"], ["OK", "Oklahoma"],
  ["OR", "Oregon"], ["PA", "Pennsylvania"], ["RI", "Rhode Island"], ["SC", "South Carolina"], ["SD", "South Dakota"],
  ["TN", "Tennessee"], ["TX", "Texas"], ["UT", "Utah"], ["VT", "Vermont"], ["VA", "Virginia"], ["WA", "Washington"],
  ["WV", "West Virginia"], ["WI", "Wisconsin"], ["WY", "Wyoming"], ["DC", "District of Columbia"],
];

const US_COUNTRY_NAMES = new Set(["us", "u s", "usa", "u s a", "united states", "united states of america"]);
const NON_US_COUNTRY_NAMES = new Set([
  "canada", "mexico", "united kingdom", "uk", "england", "scotland", "wales", "ireland", "germany", "france", "india",
  "australia", "singapore", "japan", "brazil", "netherlands", "spain", "italy", "poland", "sweden", "switzerland",
  "south korea", "new zealand", "israel", "south africa", "argentina", "colombia", "philippines",
]);
const NON_US_CITY_NAMES = new Set([
  "tbilisi", "toronto", "vancouver", "london", "berlin", "paris", "bangalore", "bengaluru", "sydney", "melbourne",
  "dublin", "singapore", "tokyo", "sao paulo", "mexico city", "amsterdam", "warsaw", "tel aviv",
]);

const stateByName = new Map<string, { code: UsStateCode; ambiguous: boolean }>();
for (const [code, name, ambiguous = false] of STATE_ENTRIES) {
  stateByName.set(normalizeText(name), { code, ambiguous });
  stateByName.set(normalizeText(code), { code, ambiguous: false });
}
stateByName.set("washington dc", { code: "DC", ambiguous: false });
stateByName.set("district columbia", { code: "DC", ambiguous: false });

function hasPhrase(haystack: string, phrase: string): boolean {
  return ` ${haystack} `.includes(` ${phrase} `);
}

function normalizeCountry(value: string): CountryClassification | undefined {
  const normalized = normalizeText(value);
  if (normalized.length === 0) return undefined;
  if (US_COUNTRY_NAMES.has(normalized)) return "US";
  return "NON_US";
}

/** Convert a US postal code or full state name to a canonical postal code. */
export function canonicalUsState(value: string): UsStateCode | undefined {
  return stateByName.get(normalizeText(value))?.code;
}

function stateFromLocationSegment(segment: string): { code: UsStateCode; ambiguous: boolean } | undefined {
  const cleaned = cleanPlainText(segment);
  if (/^[A-Z]{2}$/u.test(cleaned)) {
    return stateByName.get(normalizeText(cleaned));
  }
  const normalized = normalizeText(cleaned);
  if (normalized === "washington dc" || normalized === "district of columbia") {
    return { code: "DC", ambiguous: false };
  }
  return stateByName.get(normalized);
}

function locationSegments(location: string): string[] {
  return cleanPlainText(location)
    .split(/[,;/|]/u)
    .map((segment) => cleanPlainText(segment))
    .filter((segment) => segment.length > 0);
}

function trailingStateCandidate(normalizedLocation: string): { code: UsStateCode; ambiguous: boolean } | undefined {
  const entries = [...STATE_ENTRIES].sort((left, right) => right[1].length - left[1].length);
  for (const [code, stateName, ambiguous = false] of entries) {
    const normalizedState = normalizeText(stateName);
    if (normalizedLocation === normalizedState || normalizedLocation.endsWith(` ${normalizedState}`)) {
      return { code, ambiguous };
    }
  }
  return undefined;
}

/**
 * Conservatively classify a job location without geographic substring guesses.
 * Country values supplied by a source take precedence; unmarked ambiguous places
 * (for example, "Atlanta, Georgia") remain UNKNOWN rather than being assumed US.
 */
export function assessLocation(location: string, suppliedCountry?: string): LocationAssessment {
  const explicitCountry = suppliedCountry === undefined ? undefined : normalizeCountry(suppliedCountry);
  if (explicitCountry === "NON_US") {
    return { country: "NON_US" };
  }

  const cleanedLocation = cleanPlainText(location);
  const normalizedLocation = normalizeText(cleanedLocation);
  const segments = locationSegments(cleanedLocation);
  const normalizedSegments = segments.map(normalizeText);
  const explicitlyUs =
    explicitCountry === "US" ||
    normalizedSegments.some((segment) => US_COUNTRY_NAMES.has(segment)) ||
    hasPhrase(normalizedLocation, "united states") ||
    hasPhrase(normalizedLocation, "usa") ||
    hasPhrase(normalizedLocation, "u s");
  // Inspect full phrase boundaries as well as delimiter segments. A provider
  // often emits compound labels such as "Remote — United States and Canada";
  // treating a US substring as sufficient would fail open for US-only sources.
  const explicitlyNonUs = normalizedSegments.some((segment) => NON_US_COUNTRY_NAMES.has(segment)) ||
    normalizedSegments.some((segment) => NON_US_CITY_NAMES.has(segment)) ||
    [...NON_US_COUNTRY_NAMES].some((country) => hasPhrase(normalizedLocation, country)) ||
    [...NON_US_CITY_NAMES].some((city) => hasPhrase(normalizedLocation, city)) ||
    hasPhrase(normalizedLocation, "europe") ||
    hasPhrase(normalizedLocation, "emea");

  if (explicitlyUs && explicitlyNonUs) {
    return { country: "UNKNOWN" };
  }
  if (explicitlyNonUs) {
    return { country: "NON_US" };
  }

  const segmentStates = normalizedSegments
    .map((_, index) => stateFromLocationSegment(segments[index] ?? ""))
    .filter((state): state is { code: UsStateCode; ambiguous: boolean } => state !== undefined);
  const candidate = segmentStates.at(-1) ?? trailingStateCandidate(normalizedLocation);

  if (explicitlyUs) {
    return {
      country: "US",
      ...(candidate === undefined ? {} : { usState: candidate.code }),
    };
  }
  if (candidate !== undefined && !candidate.ambiguous) {
    return { country: "US", usState: candidate.code };
  }
  return { country: "UNKNOWN" };
}
