import { describe, expect, it } from "vitest";
import { changedSettings, DEFAULT_EXTENSION_SETTINGS, isOtherAccount } from "./api";

/**
 * M15B (Hermes D06): a fresh extension install must default to STRICT
 * redaction — never unsafe retention. (An old/inherited setting that sends
 * strict_image_redaction:false is separately overridden server-side in
 * production; see services/api alpha-blockers.test.ts.)
 */
describe("extension default settings", () => {
  it("defaults strictRedaction to true", () => {
    expect(DEFAULT_EXTENSION_SETTINGS.strictRedaction).toBe(true);
  });
});

/** Each window has its own panel; storage is what they share. */
describe("settings changed in another window", () => {
  const change = (newValue?: unknown) => ({ newValue }) as chrome.storage.StorageChange;

  it("takes every setting that changed, and only settings", () => {
    expect(
      changedSettings({ captureMode: change("text_only"), strictRedaction: change(false), consent: change({}) }),
    ).toEqual({ captureMode: "text_only", strictRedaction: false });
    expect(changedSettings({ deviceToken: change("") })).toEqual({ deviceToken: "" });
    expect(changedSettings({ consent: change() })).toBeNull();
  });

  it("knows when the account is another one: nothing unsaved may follow it there", () => {
    const from = (oldValue: unknown, newValue: unknown) => ({ oldValue, newValue }) as chrome.storage.StorageChange;
    expect(isOtherAccount({ accountEmail: from("a@x.test", "b@x.test") })).toBe(true);
    expect(isOtherAccount({ apiUrl: from("https://one.test", "https://two.test") })).toBe(true);
    expect(isOtherAccount({ accountEmail: from("a@x.test", "") })).toBe(true); // signed out on purpose
    // An expired session, and pairing the same account again, keep what was not saved.
    expect(isOtherAccount({ deviceToken: from("t", "") })).toBe(false);
    expect(isOtherAccount({ deviceToken: from("", "t2"), accountEmail: from("a@x.test", "a@x.test") })).toBe(false);
  });

  it("goes back to the default when one is removed", () => {
    expect(changedSettings({ captureMode: change() })).toEqual({ captureMode: "full" });
  });
});
