/**
 * Capture-time redaction (M3 — SECURITY_PRIVACY_GOVERNANCE data-minimization,
 * BUILD_PLAN M4 pulled forward). Runs BEFORE storage and therefore before
 * enrichment, audit, and any cloud call: what the detectors catch never
 * exists anywhere downstream. Pattern-based v0 — high-precision detectors
 * only. Street addresses are deliberately NOT detected: no regex reaches
 * acceptable precision, and false positives destroy real content (the docs'
 * ML detector pass is future work).
 */

import { isDataUrl } from "./data-url.js";

export type RedactionType =
  | "email"
  | "phone"
  | "card"
  | "api_key"
  | "ssn"
  | "iban";

export interface RedactionHit {
  type: RedactionType;
  count: number;
}

export interface RedactionResult {
  text: string;
  hits: RedactionHit[];
  total: number;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

interface Detector {
  type: RedactionType;
  pattern: RegExp;
  validate?: (match: string) => boolean;
}

// Order matters: longer/stronger matches run first so e.g. an API key that
// contains digits isn't partially eaten by the phone detector.
const DETECTORS: Detector[] = [
  {
    // Known key prefixes + generic long secrets assigned to secret-ish names.
    type: "api_key",
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bapr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|(?:api[_-]?key|token|secret|password|passwd|bearer)["'\s:=]{1,5}[A-Za-z0-9_\-./+]{16,})/gi,
  },
  { type: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { type: "ssn", pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
  { type: "iban", pattern: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}\b/g },
  {
    // 13-19 digits with optional space/dash separators, Luhn-validated to
    // avoid eating order numbers and timestamps.
    type: "card",
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    validate: (match) => {
      const digits = match.replace(/[^0-9]/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits);
    },
  },
  {
    // Conservative: international (+CC...) or clearly formatted NA numbers.
    type: "phone",
    pattern: /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|\b\d{3}[.-])\d{3}[ .-]?\d{4}\b|\+\d{1,3}[ ]?\d{2,4}[ ]?\d{3,4}[ ]?\d{3,4}\b/g,
  },
];

export interface SensitiveRange {
  start: number;
  end: number;
  type: RedactionType;
}

/** Character ranges the detectors would redact — used by visual redaction
 * (M7) to map OCR line text back onto word bounding boxes. Same detectors,
 * same precision guarantees as redactText. */
export function findSensitiveRanges(text: string): SensitiveRange[] {
  const ranges: SensitiveRange[] = [];
  for (const detector of DETECTORS) {
    const pattern = new RegExp(detector.pattern.source, detector.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      if (detector.validate && !detector.validate(match[0])) continue;
      ranges.push({ start: match.index, end: match.index + match[0].length, type: detector.type });
    }
  }
  return ranges;
}

export function redactText(input: string): RedactionResult {
  let text = input;
  const counts = new Map<RedactionType, number>();
  for (const detector of DETECTORS) {
    text = text.replace(detector.pattern, (match) => {
      if (detector.validate && !detector.validate(match)) return match;
      counts.set(detector.type, (counts.get(detector.type) ?? 0) + 1);
      return `[REDACTED:${detector.type}]`;
    });
  }
  const hits = [...counts.entries()].map(([type, count]) => ({ type, count }));
  return { text, hits, total: hits.reduce((n, h) => n + h.count, 0) };
}

/** Names whose value is a secret whatever it looks like: `reset_token`, `X-Amz-Signature`. */
const SECRET_WORD =
  /(?:^|_)(?:token|secret|password|passwd|pwd|signature|sig|otp|jwt|credentials?|assertion|apikey|(?:api|access|secret|private|auth)_key|sess(?:ion)?_?id|(?:auth|reset|invite|verification|login|access)_code)$/;
/** Names that are one only on their own: `code` is, `country_code` is not. */
const SECRET_NAME = /^(?:code|key|auth|authorization|pass|pin|sid|session|nonce|ticket|hmac|card|cvv|cvc|ssn|iban)$/;
const URL_MARK = "REDACTED";

const decode = (part: string): string => {
  try {
    return decodeURIComponent(part.replace(/\+/g, " "));
  } catch {
    return part;
  }
};

/**
 * Hides the secrets an address carries (reset and magic links, OAuth answers,
 * signed files, user:password@) and any e-mail or key inside it. Everything
 * else stays byte for byte, so the link still opens the page. Long numeric ids
 * are not treated as cards: one in ten would pass the card check.
 */
export function redactUrl(url: string, tally?: Map<RedactionType, number>): string {
  try {
    new URL(url);
  } catch {
    return redactDeep(url, tally);
  }
  const hide = (type: RedactionType): string => {
    tally?.set(type, (tally.get(type) ?? 0) + 1);
    return URL_MARK;
  };
  const found = (part: string): RedactionType | undefined =>
    findSensitiveRanges(decode(part)).find((range) => range.type !== "card")?.type;
  const path = (text: string): string =>
    text
      .split("/")
      .map((segment) => {
        const type = found(segment);
        return type ? hide(type) : segment;
      })
      .join("/");
  const params = (text: string): string => {
    const pairs = text.split("&").map((pair) => {
      const at = pair.indexOf("=");
      if (at < 0) return { raw: pair, name: "", value: "" };
      const name = decode(pair.slice(0, at))
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_");
      return { raw: pair, name, value: pair.slice(at + 1), prefix: pair.slice(0, at + 1) };
    });
    // `state` is an OAuth secret next to a code; on its own it is a filter.
    const oauth = pairs.some((p) => p.name === "code" || p.name.endsWith("_token"));
    return pairs
      .map(({ raw, name, value, prefix }) => {
        if (!value || value === URL_MARK) return raw;
        const named =
          (SECRET_WORD.test(name) && !name.endsWith("page_token")) ||
          SECRET_NAME.test(name) ||
          (oauth && name === "state");
        const type = found(value) ?? (named ? "api_key" : undefined);
        return type ? prefix + hide(type) : raw;
      })
      .join("&");
  };

  const [, base = "", query, hash] = /^([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(url) ?? [];
  const [, origin = "", rest = ""] = /^([a-z][a-z0-9+.-]*:(?:\/\/[^/]*)?)([\s\S]*)$/i.exec(base) ?? [];
  const user = origin.lastIndexOf("@");
  if (user >= 0) hide("api_key");
  const host = user >= 0 ? origin.slice(0, origin.indexOf("//") + 2) + origin.slice(user + 1) : origin;
  const [route = "", ...routeQuery] = (hash ?? "").split("?"); // "#/reset?token=…"
  const fragment = routeQuery.length
    ? `${path(route)}?${params(routeQuery.join("?"))}`
    : route.includes("=")
      ? `#${params(route.slice(1))}`
      : path(route);
  return host + path(rest) + (query ? `?${params(query.slice(1))}` : "") + fragment;
}

/** Redact every string field of a JSON-ish value in place (returns a copy). */
export function redactDeep<T>(value: T, tally?: Map<RedactionType, number>): T {
  if (typeof value === "string") {
    const result = redactText(value);
    if (tally) {
      for (const hit of result.hits) {
        tally.set(hit.type, (tally.get(hit.type) ?? 0) + hit.count);
      }
    }
    return result.text as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeep(v, tally)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Data URLs (screenshots) are binary payloads, not text to scan.
      // Case-insensitive (M15C): `DATA:...` is still a data URI.
      out[k] = isDataUrl(v) ? v : redactDeep(v, tally);
    }
    return out as T;
  }
  return value;
}
