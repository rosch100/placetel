import {
  parsePhoneNumberFromString,
  type CountryCode,
  type NumberType,
} from "libphonenumber-js/max";
import { assertNever } from "../utils/exhaustive.js";

const ANONYMOUS_TOKENS = new Set([
  "",
  "anonymous",
  "restricted",
  "unknown",
  "private",
  "unavailable",
  "withheld",
  "blocked",
  "unbekannt",
  "unterdrückt",
  "unterdrueckt",
]);

const DIRECTIONAL_AND_ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const STRIP_PUNCTUATION_RE = /[\s()\-/.]/g;
const INTERNAL_DIGITS_RE = /^\d{2,5}$/;
const GERMAN_SPECIAL_RATE_PREFIXES = ["+49180", "+49137", "+49900", "+49138", "+49190"];

export type NormalizedPhone =
  | { readonly kind: "anonymous"; readonly raw: string }
  | { readonly kind: "internal"; readonly raw: string; readonly digits: string }
  | {
      readonly kind: "valid";
      readonly raw: string;
      readonly e164: string;
      readonly national: string;
      readonly country: CountryCode | undefined;
      readonly numberType: NumberType | undefined;
      readonly isSpecialRate: boolean;
    }
  | { readonly kind: "invalid"; readonly raw: string; readonly cleaned: string };

export function sanitizeRawPhone(raw: string): string {
  return raw.replace(DIRECTIONAL_AND_ZERO_WIDTH_RE, "").trim();
}

export function normalizePhoneNumber(
  rawInput: string | null | undefined,
  defaultCountry: CountryCode = "DE",
): NormalizedPhone {
  const raw = rawInput ?? "";
  const trimmed = sanitizeRawPhone(raw);
  const lower = trimmed.toLowerCase();

  if (ANONYMOUS_TOKENS.has(lower)) {
    return { kind: "anonymous", raw };
  }

  let cleaned = trimmed.replace(STRIP_PUNCTUATION_RE, "");

  // Handle SIP URIs such as "02211234567@fpbx.de" or "+492211234567@sip.example.de"
  const atIndex = cleaned.indexOf("@");
  if (atIndex > 0) {
    cleaned = cleaned.slice(0, atIndex);
  }

  if (ANONYMOUS_TOKENS.has(cleaned.toLowerCase())) {
    return { kind: "anonymous", raw };
  }

  if (INTERNAL_DIGITS_RE.test(cleaned)) {
    return { kind: "internal", raw, digits: cleaned };
  }

  // Convert international "00..." prefix to "+..."
  if (cleaned.startsWith("00") && cleaned.length > 4) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  const parsed = parsePhoneNumberFromString(cleaned, defaultCountry);
  if (!parsed || !parsed.isPossible()) {
    return { kind: "invalid", raw, cleaned };
  }

  const e164 = parsed.number;
  const national = toPlacetelNational(e164);
  const numberType = parsed.getType();
  const isSpecialRate =
    GERMAN_SPECIAL_RATE_PREFIXES.some((prefix) => e164.startsWith(prefix)) ||
    numberType === "PREMIUM_RATE" ||
    numberType === "SHARED_COST";

  return {
    kind: "valid",
    raw,
    e164,
    national,
    country: parsed.country,
    numberType,
    isSpecialRate,
  };
}

/**
 * Placetel REST API v2 expects German numbers in national format (e.g. "02211234567")
 * for /routings/{number} and /calls?filter[from_number]=...
 */
export function toPlacetelNational(e164: string): string {
  if (e164.startsWith("+49")) {
    return `0${e164.slice(3)}`;
  }
  if (e164.startsWith("+")) {
    return `00${e164.slice(1)}`;
  }
  return e164;
}

/**
 * Extracts a conservative company trunk stem (at least 7 digits after country code)
 * for landline/non-mobile numbers so calls from a different extension (-89 vs -0)
 * of a known company can reduce false positives without blindly whitelisting short prefixes.
 */
export function extractCompanyStem(e164: string): string | null {
  const parsed = parsePhoneNumberFromString(e164, "DE");
  if (!parsed || !parsed.isValid()) {
    return null;
  }
  const type = parsed.getType();
  if (type === "MOBILE" || type === "PERSONAL_NUMBER") {
    return null;
  }

  const nationalDigits = parsed.nationalNumber;
  if (nationalDigits.length < 9) {
    return null;
  }

  // Drop trailing 2 digits (typical 2-digit extension); keep at least 7 national digits.
  const stemNational = nationalDigits.slice(0, -2);
  if (stemNational.length < 7) {
    return null;
  }
  return `+${parsed.countryCallingCode}${stemNational}`;
}

/**
 * Returns the /100 number block prefix (E.164 without the last 2 digits)
 * used for local call-center burst detection.
 */
export function extractBlock100Prefix(e164: string): string | null {
  if (!e164.startsWith("+") || e164.length < 8) {
    return null;
  }
  return e164.slice(0, -2);
}

export function formatPhoneForDisplay(normalized: NormalizedPhone): string {
  switch (normalized.kind) {
    case "anonymous":
      return "Unterdrückte Rufnummer";
    case "internal":
      return `Intern (${normalized.digits})`;
    case "invalid":
      return normalized.raw || "Ungültige Nummer";
    case "valid": {
      const parsed = parsePhoneNumberFromString(normalized.e164, "DE");
      return parsed ? parsed.formatInternational() : normalized.e164;
    }
    default:
      return assertNever(normalized, "formatPhoneForDisplay");
  }
}
