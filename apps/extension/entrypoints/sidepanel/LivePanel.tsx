import type { LiveAnswerRating } from "@nova/schema";
import { useEffect, useRef, useState } from "react";
import type { LiveSessionState, SurfaceLostReason } from "../../utils/live.js";
import { LiveSession } from "../../utils/live.js";
import { fetchProjects, postMoment, trackEvent, type ExtensionSettings } from "../../utils/api.js";

/**
 * Live Context Mode v0 UI. Explicit start/stop, always-visible recording
 * indicator with remaining time, grounded Q&A, and "save this moment".
 * "save this" typed into the question box is recognized as a save command.
 */
const SAVE_COMMAND = /^(save|capture) (this|that|it|this moment|the moment)\b/i;

const SURFACE_LOST_MESSAGE: Record<SurfaceLostReason, string> = {
  tab_closed: "Live session ended: its tab was closed. Buffer discarded.",
  tab_moved: "Live session ended: its tab moved to another window. Buffer discarded.",
  navigated: "Live session ended: its tab navigated to another page. Buffer discarded.",
};

export function LivePanel({
  settings,
  onExit,
}: {
  settings: ExtensionSettings;
  onExit: (message: string | null) => void;
}) {
  const sessionRef = useRef<LiveSession | null>(null);
  const [state, setState] = useState<LiveSessionState | null>(null);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [projectId, setProjectId] = useState("");
  const [, forceTick] = useState(0);
  const startedRef = useRef(false);

  /** Only a session logged as started is logged as stopped: both land in the
   * user-visible audit log. */
  function trackStopped(reason: SurfaceLostReason | "unmount" | "user") {
    if (startedRef.current) trackEvent(settings, "live_session_stopped", { reason });
    startedRef.current = false;
  }

  useEffect(() => {
    const session = new LiveSession();
    session.captureMode = settings.captureMode;
    sessionRef.current = session;
    session.onUpdate = () => setState(session.state());
    session.onExpired = () => {
      onExit("Live session reached the 30-minute limit and was ended. Buffer discarded.");
    };
    session.onSurfaceLost = (reason) => {
      trackStopped(reason);
      onExit(SURFACE_LOST_MESSAGE[reason]);
    };
    void session
      .start()
      .then((running) => {
        if (!running) return; // ended while starting: whoever ended it told the user
        // Only sessions that could observe their tab count as started
        // (live_bar's save rate is per started session).
        startedRef.current = true;
        trackEvent(settings, "live_session_started", { mode: settings.captureMode });
        setState(session.state());
      })
      .catch((err) => onExit((err as Error).message));
    void fetchProjects(settings).then(setProjects);

    const ticker = setInterval(() => forceTick((n) => n + 1), 1000);
    return () => {
      clearInterval(ticker);
      // Panel unmount = session over. The buffer dies here, by design.
      if (session.active) trackStopped("unmount");
      session.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const session = sessionRef.current;
  const live = session?.state() ?? state;

  async function saveMoment(note: string) {
    if (!session) return;
    setBusy(true);
    setNotice(null);
    try {
      const body = session.buildSaveRequest(note, projectId || null);
      const created = await postMoment(settings, body);
      setNotice(
        `Moment saved${created.task ? ` — task “${created.task.title}” created` : ""}. Session continues.`,
      );
    } catch (err) {
      setNotice(`Save failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onAsk() {
    if (!session || !question.trim()) return;
    const text = question.trim();
    setQuestion("");
    // "save this" is a command, not a question.
    if (SAVE_COMMAND.test(text)) {
      await saveMoment(text);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await session.ask(settings, text);
      setState(session.state());
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function onRate(answerId: string, rating: LiveAnswerRating) {
    if (!session) return;
    setNotice(null);
    try {
      await session.rate(settings, answerId, rating);
    } catch (err) {
      setNotice((err as Error).message);
    }
  }

  function onStop() {
    trackStopped("user");
    session?.stop();
    onExit("Live session ended. The buffer was discarded — only saved moments remain.");
  }

  if (!live) return <div>Starting live session…</div>;

  const mins = Math.floor(live.remainingMs / 60_000);
  const secs = Math.floor((live.remainingMs % 60_000) / 1000);

  return (
    <div className="live-panel">
      <div className="live-indicator">
        <span className="live-dot" /> LIVE — observing the tab where it started · {mins}:
        {String(secs).padStart(2, "0")} left
      </div>
      <div className="meta">
        {live.page.title ?? "Untitled"} · {live.frames} frames · {live.texts} text
        snapshots · {(live.bytes / 1024 / 1024).toFixed(1)}MB buffered (in memory only)
      </div>
      {live.lastError && <div className="disclosure">{live.lastError}</div>}

      <div className="qa-log">
        {live.qa.length === 0 && (
          <div className="muted-small">
            Ask about what you're watching — answers use only the live buffer.
            Type “save this” to keep the current moment.
          </div>
        )}
        {live.qa.map((x, i) => (
          <div key={i} className="qa-item">
            <div className="qa-q">Q: {x.question}</div>
            <div className="qa-a">{x.answer}</div>
            {x.answerId && (
              <div className="qa-rating" role="group" aria-label="Rate this answer">
                <span>Did this match what was on screen?</span>
                {(["up", "down"] as const).map((r) => (
                  <button
                    key={r}
                    aria-label={r === "up" ? "Yes, it matched" : "No, it did not match"}
                    aria-pressed={x.rating === r}
                    disabled={x.ratingInFlight}
                    onClick={() => void onRate(x.answerId!, r)}
                  >
                    {r === "up" ? "👍" : "👎"}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      <textarea
        rows={2}
        placeholder='Ask a question, or type "save this"…'
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void onAsk();
          }
        }}
        disabled={busy}
      />
      <label htmlFor="live-project">Project for saved moments</label>
      <select
        id="live-project"
        value={projectId}
        onChange={(e) => setProjectId(e.target.value)}
      >
        <option value="">— none yet —</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <div className="row">
        <button className="primary" onClick={() => void onAsk()} disabled={busy || !question.trim()}>
          {busy ? "Working…" : "Ask"}
        </button>
        <button onClick={() => void saveMoment("")} disabled={busy}>
          Save this moment
        </button>
        <button className="danger" onClick={onStop}>
          End session
        </button>
      </div>
      {notice && <div className="success">{notice}</div>}
      <div className="disclosure">
        The live buffer stays on this device and is destroyed when the session
        ends. Questions send a small redacted slice (recent frames + visible
        text) to the configured model. Text is auto-redacted; anything visible
        inside the frames themselves is not.
      </div>
    </div>
  );
}
