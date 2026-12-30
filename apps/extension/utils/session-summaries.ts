/**
 * Session summaries the user chose to save (docs/MVP_SCOPE.md §3 point 13),
 * kept in chrome.storage.local on this device and shown only to the account
 * they were saved under. Aggregates and page address only; nothing is sent.
 * Used only with LIVE_FREEZE_AND_SUMMARY on.
 */

import { redactText, redactUrl } from "@nova/context-engine";
import type { ExtensionSettings } from "./api.js";
import type { LiveSessionSummarySaveRecord } from "./live-session-summary.js";

export const SESSION_SUMMARIES_KEY = "liveSessionSummaries";
const MAX_KEPT = 20;

export interface SavedSessionSummary {
  id: string;
  savedAt: string;
  account: string;
  record: LiveSessionSummarySaveRecord;
}

const accountOf = (s: ExtensionSettings) => `${s.apiUrl} ${s.accountEmail}`;

async function readAll(): Promise<SavedSessionSummary[]> {
  const stored = await chrome.storage.local.get({ [SESSION_SUMMARIES_KEY]: [] });
  const list: unknown = stored[SESSION_SUMMARIES_KEY];
  return Array.isArray(list) ? (list as SavedSessionSummary[]) : [];
}

export async function saveSummaryRecord(
  settings: ExtensionSettings,
  record: LiveSessionSummarySaveRecord,
): Promise<void> {
  const page = record.page && {
    ...record.page,
    ...(record.page.url ? { url: redactUrl(record.page.url) } : {}),
    ...(record.page.title ? { title: redactText(record.page.title).text } : {}),
  };
  const saved: SavedSessionSummary = {
    id: crypto.randomUUID(),
    savedAt: new Date().toISOString(),
    account: accountOf(settings),
    record: { ...record, page },
  };
  await chrome.storage.local.set({
    [SESSION_SUMMARIES_KEY]: [saved, ...(await readAll())].slice(0, MAX_KEPT),
  });
}

/** Newest first. */
export async function loadSummaryRecords(
  settings: ExtensionSettings,
): Promise<SavedSessionSummary[]> {
  return (await readAll()).filter((s) => s.account === accountOf(settings));
}

/** Delete this account's summaries, or with no settings everyone's. */
export async function clearSummaryRecords(settings?: ExtensionSettings): Promise<void> {
  if (!settings) {
    await chrome.storage.local.remove(SESSION_SUMMARIES_KEY);
    return;
  }
  const account = accountOf(settings);
  await chrome.storage.local.set({
    [SESSION_SUMMARIES_KEY]: (await readAll()).filter((s) => s.account !== account),
  });
}
