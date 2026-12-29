import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The client's Idempotency-Key for one capture: null when it sent none. */
export function parseCaptureKey(header: string | string[] | undefined): string | null | "invalid" {
  if (header === undefined) return null;
  return typeof header === "string" && UUID.test(header) ? header.toLowerCase() : "invalid";
}

/**
 * The moment id a capture key maps to. The same user and key always give the
 * same id, so the primary key refuses a second copy and no column or
 * migration is needed. The user is part of the hash: a key seen or guessed by
 * another account maps to a different id and reveals nothing.
 */
export function momentIdForCapture(userId: string, key: string): string {
  const h = createHash("sha256").update(`nova.capture\0${userId}\0${key}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x80; // UUID version 8 (custom)
  h[8] = (h[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const s = h.subarray(0, 16).toString("hex");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
