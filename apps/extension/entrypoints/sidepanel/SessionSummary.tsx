import { useEffect, useState } from "react";
import type { ExtensionSettings } from "../../utils/api.js";
import {
  saveLiveSessionSummary,
  type LiveSessionEndReason,
  type LiveSessionSummary,
} from "../../utils/live-session-summary.js";
import {
  clearSummaryRecords,
  loadSummaryRecords,
  saveSummaryRecord,
  type SavedSessionSummary,
} from "../../utils/session-summaries.js";

function endedBy(reason: LiveSessionEndReason): string {
  switch (reason) {
    case "manual":
      return "ended by you";
    case "limit":
      return "30-minute limit reached";
    case "panic":
      return "forgotten";
    case "surface_close":
      return "its tab went away";
    case "screen_lock":
      return "screen locked";
    case "inactivity":
      return "inactive";
    case "indicator_failure":
      return "indicator failed";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function aggregates({ durationMs, counters }: Pick<LiveSessionSummary, "durationMs" | "counters">) {
  const secs = Math.floor(durationMs / 1000);
  return [
    `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`,
    count(counters.frames, "frame"),
    `${count(counters.questionsAnswered, "question")} answered`,
    `${count(counters.promotions, "moment")} marked to save`,
  ].join(" · ");
}

/** What the session that just ended amounted to, and the explicit save. */
export function SessionSummaryCard({
  summary,
  settings,
  onSaved,
  onClose,
}: {
  summary: LiveSessionSummary;
  settings: ExtensionSettings;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    const result = saveLiveSessionSummary(summary, { confirmed: true });
    if (!result.ok) return;
    setSaving(true);
    setError(null);
    try {
      await saveSummaryRecord(settings, result.record);
      setSaved(true);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card" role="group" aria-label="Session summary">
      <strong>Session summary — {endedBy(summary.endReason)}</strong>
      {summary.saveOffered ? (
        <>
          <div className="meta">{aggregates(summary)}</div>
          {summary.page && <div className="meta">{summary.page.title ?? summary.page.url}</div>}
          <div className="disclosure">
            The buffer is gone. Saving keeps only these numbers and the page address, on this
            device.
          </div>
        </>
      ) : (
        <div className="meta">Nothing from this session is kept, so there is nothing to save.</div>
      )}
      <div className="row">
        {summary.saveOffered && (
          <button className="primary" onClick={() => void save()} disabled={saving || saved}>
            {saved ? "Summary saved" : "Save summary"}
          </button>
        )}
        <button onClick={onClose}>Close</button>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
    </div>
  );
}

/** The summaries saved on this device, so they can be read and deleted. */
export function SavedSummaries({
  settings,
  version,
}: {
  settings: ExtensionSettings;
  /** Changes when one is saved. */
  version: number;
}) {
  const [items, setItems] = useState<SavedSessionSummary[]>([]);

  useEffect(() => {
    let current = true;
    void loadSummaryRecords(settings).then((list) => current && setItems(list));
    return () => {
      current = false;
    };
  }, [settings, version]);

  if (!items.length) return null;
  return (
    <details className="settings">
      <summary>Saved session summaries ({items.length})</summary>
      <div>
        {items.map(({ id, savedAt, record }) => (
          <div key={id} className="meta">
            <strong>{record.page?.title ?? "Live session"}</strong>
            <br />
            {new Date(savedAt).toLocaleString()} · {aggregates(record)}
          </div>
        ))}
        <button onClick={() => void clearSummaryRecords(settings).then(() => setItems([]))}>
          Delete saved summaries
        </button>
      </div>
    </details>
  );
}
