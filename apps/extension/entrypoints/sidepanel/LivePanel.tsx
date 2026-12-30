import type { LiveAnswerRating } from "@nova/schema";
import { useEffect, useRef, useState } from "react";
import type { LiveSessionState, SurfaceLostReason } from "../../utils/live.js";
import { LiveSession } from "../../utils/live.js";
import {
  fetchProjects,
  trackEvent,
  transcribeAudio,
  type ExtensionSettings,
} from "../../utils/api.js";
import { LiveTalk, routeTranscript, type LiveTalkPhase } from "../../utils/live-talk.js";
import type { LiveSessionSummary } from "../../utils/live-session-summary.js";
import { newUnsaved, sendUnsaved, type UnsavedMoment } from "../../utils/unsaved-moment.js";
import { PushToTalkRecorder } from "../../utils/voice.js";
import { TalkButton } from "./TalkButton.js";

/**
 * Live Context Mode v0 UI. Explicit start/stop, always-visible recording
 * indicator with remaining time, grounded Q&A (typed or push-to-talk), and
 * "save this moment". "save this", typed or spoken, is a save command.
 */
const SAVE_COMMAND = /^(save|capture) (this|that|it|this moment|the moment)\b/i;
/** The panic gesture (docs/CONTEXT_BUFFER.md §6). The whole utterance, so a
 * question that merely starts with these words does not purge. */
const FORGET_COMMAND = /^\s*nova[\s,.:;!-]*forget[\s.!]*$/i;

const SURFACE_LOST_MESSAGE: Record<SurfaceLostReason, string> = {
  tab_closed: "Live session ended: its tab was closed. Buffer discarded.",
  tab_moved: "Live session ended: its tab moved to another window. Buffer discarded.",
  navigated: "Live session ended: its tab navigated to another page. Buffer discarded.",
};

export function LivePanel({
  settings,
  onUnsaved,
  onForget,
  onExit,
}: {
  settings: ExtensionSettings;
  /** A moment the user asked to save and Nova has not confirmed. The app keeps
   * it: this panel, and the buffer it came from, may be gone by then. */
  onUnsaved: (moment: UnsavedMoment) => void;
  /** "Nova forget": drop these moments if they are still waiting. */
  onForget: (keys: string[]) => void;
  /** `summary` only after an explicit end with the summary flag on. */
  onExit: (message: string | null, summary?: LiveSessionSummary | null) => void;
}) {
  const sessionRef = useRef<LiveSession | null>(null);
  const [state, setState] = useState<LiveSessionState | null>(null);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const clearMessages = () => {
    setNotice(null);
    setProblem(null);
  };
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [projectId, setProjectId] = useState("");
  const [, forceTick] = useState(0);
  const startedRef = useRef(false);
  const momentKeysRef = useRef<string[]>([]);
  const forgottenRef = useRef(false);
  /** The snapshot the current hold of the talk button froze, if any. */
  const talkFreezeRef = useRef<Promise<number | null> | null>(null);

  /** Only a session logged as started is logged as stopped: both land in the
   * user-visible audit log. */
  function trackStopped(reason: SurfaceLostReason | "unmount" | "user") {
    if (startedRef.current) trackEvent(settings, "live_session_stopped", { reason });
    startedRef.current = false;
  }

  useEffect(() => {
    const session = new LiveSession();
    session.setCaptureMode(settings.captureMode);
    sessionRef.current = session;
    session.onUpdate = () => setState(session.state());
    session.onExpired = (summary) => {
      onExit("Live session reached the 30-minute limit and was ended. Buffer discarded.", summary);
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

  useEffect(() => {
    sessionRef.current?.setCaptureMode(settings.captureMode);
  }, [settings.captureMode]);

  const talkRef = useRef<LiveTalk | null>(null);
  const [talkPhase, setTalkPhase] = useState<LiveTalkPhase>("idle");
  // The transcript arrives seconds after the press: it must meet the panel as
  // it is then, not as it was when the button went down.
  const onTranscriptRef = useRef<(transcript: string) => void>(() => {});
  onTranscriptRef.current = (transcript) => {
    talkFreezeRef.current = null;
    // Never held back for review or for a request in flight: panic goes first.
    if (sessionRef.current?.freezeAndSummary && FORGET_COMMAND.test(transcript)) {
      onForgetSession();
      return;
    }
    const { send, text } = routeTranscript(transcript, { typed: question, busy });
    if (send) void submit(text);
    else setQuestion(text);
  };

  useEffect(() => {
    const talk = new LiveTalk({
      recorder: new PushToTalkRecorder(),
      transcribe: async (clip) => (await transcribeAudio(settings, clip)).transcript,
      onPhase: setTalkPhase,
      onTranscript: (transcript) => onTranscriptRef.current(transcript),
      onNotice: (message) => {
        // The hold came to nothing, so the invocation it froze is dismissed.
        const freeze = talkFreezeRef.current;
        talkFreezeRef.current = null;
        void freeze?.then((generation) => {
          if (generation !== null) sessionRef.current?.dismiss(generation);
        });
        setProblem(message);
      },
    });
    talkRef.current = talk;
    // However the session ends, the panel unmounts: the mic closes with it.
    return () => talk.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const talkBlocked = busy || talkPhase === "transcribing";

  function onTalkStart() {
    if (talkBlocked) return;
    clearMessages();
    // Invocation is the press, not the transcript that arrives seconds later.
    if (sessionRef.current?.freezeAndSummary && talkPhase === "idle") {
      talkFreezeRef.current = sessionRef.current.invoke();
    }
    void talkRef.current?.press();
  }

  function onTalkStop() {
    void talkRef.current?.release();
  }

  const session = sessionRef.current;
  const live = session?.state() ?? state;

  // The log is short: without this, from the second or third answer on, the new
  // one lands below its edge and nothing seems to have happened.
  const logRef = useRef<HTMLDivElement>(null);
  const answers = live?.qa.length ?? 0;
  useEffect(() => {
    const last = logRef.current?.lastElementChild;
    if (!answers || !(last instanceof HTMLElement) || !logRef.current) return;
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    logRef.current.scrollTo({ top: last.offsetTop - logRef.current.offsetTop, behavior: calm ? "auto" : "smooth" });
  }, [answers]);

  async function saveMoment(note: string) {
    if (!session) return;
    setBusy(true);
    clearMessages();
    let moment: UnsavedMoment;
    try {
      if (session.freezeAndSummary) await session.invoke();
      moment = newUnsaved(
        session.buildSaveRequest(note, projectId || null),
        settings.captureMode,
      );
    } catch (err) {
      setProblem((err as Error).message);
      setBusy(false);
      return;
    }
    momentKeysRef.current.push(moment.key);
    try {
      const created = await sendUnsaved(settings, moment);
      setNotice(
        `Moment saved${created.task ? ` — task “${created.task.title}” created` : ""}. Session continues.`,
      );
    } catch (err) {
      if (!forgottenRef.current) onUnsaved(moment);
      setProblem(`Not saved yet: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onAsk() {
    if (!question.trim()) return;
    setQuestion("");
    await submit(question.trim());
  }

  async function submit(text: string) {
    if (!session) return;
    if (session.freezeAndSummary && FORGET_COMMAND.test(text)) {
      onForgetSession();
      return;
    }
    // "save this" is a command, not a question.
    if (SAVE_COMMAND.test(text)) {
      await saveMoment(text);
      return;
    }
    setBusy(true);
    clearMessages();
    try {
      await session.ask(settings, text);
      setState(session.state());
    } catch (err) {
      setProblem((err as Error).message);
      // Not answered: give it back to retry, unless the box is in use again.
      setQuestion((current) => (current.trim() ? current : text));
    } finally {
      setBusy(false);
    }
  }

  async function onRate(answerId: string, rating: LiveAnswerRating) {
    if (!session) return;
    clearMessages();
    try {
      await session.rate(settings, answerId, rating);
    } catch (err) {
      setProblem((err as Error).message);
    }
  }

  function onStop() {
    trackStopped("user");
    const summary = session?.end("manual");
    onExit("Live session ended. The buffer was discarded — only saved moments remain.", summary);
  }

  /** "Nova forget": purge first, no confirmation. */
  function onForgetSession() {
    forgottenRef.current = true;
    trackStopped("user");
    const summary = sessionRef.current?.end("panic");
    onForget(momentKeysRef.current);
    onExit("Nova forgot this session. The buffer was discarded.", summary);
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
      {typeof live.frozenAt === "number" && (
        <div className="frozen" role="status">
          <span>
            Frozen moment from {Math.max(0, Math.round((Date.now() - live.frozenAt) / 1000))} s ago:
            questions and “save this” use it.
          </span>
          <button onClick={() => session?.dismiss()}>Dismiss</button>
        </div>
      )}

      <div className="qa-log" ref={logRef} role="log" aria-label="Answers">
        {live.qa.length === 0 && (
          <div className="muted-small">
            Ask about what you're watching — answers use only the live buffer.
            Say or type “save this” to keep the current moment.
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

      <TalkButton
        phase={talkPhase}
        blocked={talkBlocked}
        label="🎤 Hold to ask"
        listeningLabel="● Listening… release to ask"
        onStart={onTalkStart}
        onStop={onTalkStop}
      />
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
        {session?.freezeAndSummary && (
          <button className="danger" onClick={onForgetSession}>
            Nova forget
          </button>
        )}
      </div>
      {notice && <div className="success" role="status">{notice}</div>}
      {problem && <div className="error" role="alert">{problem}</div>}
      <div className="disclosure">
        The live buffer stays on this device and is destroyed when the session
        ends. Questions send a small redacted slice (recent frames + visible
        text) to the configured model. Text is auto-redacted; anything visible
        inside the frames themselves is not. Voice is recorded only while you
        hold the button and is transcribed by a cloud service (OpenAI Whisper);
        audio is not stored.
      </div>
    </div>
  );
}
