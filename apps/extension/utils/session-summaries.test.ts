import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from "./api";
import type { LiveSessionSummarySaveRecord } from "./live-session-summary";
import {
  clearSummaryRecords,
  loadSummaryRecords,
  saveSummaryRecord,
  SESSION_SUMMARIES_KEY,
} from "./session-summaries";

const ana: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, accountEmail: "ana@example.com" };
const bob: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS, accountEmail: "bob@example.com" };

const record: LiveSessionSummarySaveRecord = {
  kind: "live_session_summary",
  durationMs: 1_000,
  endReason: "manual",
  counters: { frames: 1, transcriptSegments: 0, questionsAnswered: 0, promotions: 0 },
  page: { app: "browser", url: "https://a.example/reset?token=abcdef123456", title: "A" },
};

let store: Record<string, unknown>;

beforeEach(() => {
  store = {};
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (defaults: Record<string, unknown>) => ({ ...defaults, ...store }),
        set: async (items: Record<string, unknown>) => void Object.assign(store, items),
        remove: async (key: string) => void delete store[key],
      },
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("saved session summaries", () => {
  it("keeps the newest 20, without secrets in the address", async () => {
    for (let i = 0; i < 22; i++) await saveSummaryRecord(ana, { ...record, durationMs: i });
    const saved = await loadSummaryRecords(ana);
    expect(saved).toHaveLength(20);
    expect(saved[0]!.record.durationMs).toBe(21);
    expect(JSON.stringify(store)).not.toContain("abcdef123456");
  });

  it("shows each account only its own, and deletes per account or everything", async () => {
    await saveSummaryRecord(ana, record);
    await saveSummaryRecord(bob, record);
    expect(await loadSummaryRecords(ana)).toHaveLength(1);
    await clearSummaryRecords(ana);
    expect(await loadSummaryRecords(ana)).toEqual([]);
    expect(await loadSummaryRecords(bob)).toHaveLength(1);
    await clearSummaryRecords();
    expect(store).not.toHaveProperty(SESSION_SUMMARIES_KEY);
  });
});
