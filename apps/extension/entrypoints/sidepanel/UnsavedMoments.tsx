import { useState } from "react";
import type { ExtensionSettings } from "../../utils/api.js";
import { sendUnsaved, type UnsavedMoment } from "../../utils/unsaved-moment.js";

/** Live moments Nova has not confirmed: they wait here, also after the session
 * ends, until they are saved or thrown away. */
export function UnsavedMoments({
  moments,
  settings,
  onDone,
}: {
  moments: UnsavedMoment[];
  settings: ExtensionSettings;
  onDone: (key: string, saved: string | null) => void;
}) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function retry(moment: UnsavedMoment) {
    setSending(moment.key);
    setError(null);
    try {
      const created = await sendUnsaved(settings, moment);
      onDone(moment.key, `Saved moment ${created.id.slice(0, 8)}…`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(null);
    }
  }

  if (!moments.length) return null;
  return (
    <div className="unsaved" role="group" aria-label="Moments not saved yet">
      {moments.map((m) => (
        <div key={m.key}>
          <div className="meta">
            Not saved yet: <strong>{m.body.source_meta?.title ?? "Live session moment"}</strong>
          </div>
          <div className="row">
            <button onClick={() => void retry(m)} disabled={sending !== null}>
              {sending === m.key ? "Saving…" : "Try again"}
            </button>
            <button onClick={() => onDone(m.key, null)} disabled={sending === m.key}>
              Discard
            </button>
          </div>
        </div>
      ))}
      {error && <div className="error">{error}</div>}
    </div>
  );
}
