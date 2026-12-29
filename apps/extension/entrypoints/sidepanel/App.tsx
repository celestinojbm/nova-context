import { useEffect, useRef, useState } from "react";
import { buildIntentInput, type ProjectSuggestion } from "@nova/schema";
import { CAPTURE_MODES, type CaptureMode } from "@nova/context-engine";
import {
  disconnect,
  fetchProjects,
  loadSettings,
  postMoment,
  saveSettings,
  SessionExpiredError,
  suggestProjectsPreview,
  trackEvent,
  transcribeAudio,
  TranscriptionUnavailable,
  type ExtensionSettings,
} from "../../utils/api.js";
import { acceptConsent, hasValidConsent, resetConsent } from "../../utils/consent.js";
import { Connect } from "./Connect.js";
import { Onboarding } from "./Onboarding.js";
import {
  captureActiveTab,
  toCreateMomentRequest,
  type CaptureDraft,
} from "../../utils/capture.js";
import {
  assignedCaptureShortcut,
  decideShortcut,
  watchCaptureRequests,
  type CaptureRequest,
} from "../../utils/capture-shortcut.js";
import {
  clearPending,
  keepPending,
  loadPending,
  newPending,
  readyToSend,
  suggestProject,
  type PendingCapture,
} from "../../utils/pending-capture.js";
import { LivePanel } from "./LivePanel.js";
import { PushToTalkRecorder } from "../../utils/voice.js";

// M1 side-panel state machine (docs/BUILD_PLAN.md §6):
// idle → capturing → confirm-card ↔ listening → (submit) → idle.
// Live mode arrives in M3.
type PanelState = "idle" | "capturing" | "confirm" | "submitting" | "live";

export function App() {
  const [state, setState] = useState<PanelState>("idle");
  const [pending, setPending] = useState<PendingCapture | null>(null);
  const [restored, setRestored] = useState(false);
  const draft = pending?.draft ?? null;
  const intent = pending?.intent ?? "";
  const projectId = pending?.projectId ?? "";
  const edit = (change: (p: PendingCapture) => Partial<PendingCapture>) =>
    setPending((prev) => (prev ? { ...prev, ...change(prev) } : prev));
  // The capture on screen now. An answer that comes back late (transcript,
  // project suggestion) belongs to the capture it was asked for: if that one was
  // cancelled or saved meanwhile, it must not land in the next.
  const onScreen = useRef<CaptureDraft | null>(null);
  onScreen.current = draft;
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [suggestion, setSuggestion] = useState<ProjectSuggestion | null>(null);
  const [settings, setSettings] = useState<ExtensionSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [consented, setConsented] = useState<boolean | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const recorderRef = useRef(new PushToTalkRecorder());
  const [shortcutRequest, setShortcutRequest] = useState<CaptureRequest | null>(null);
  const [shortcutNotice, setShortcutNotice] = useState<string | null>(null);
  // null = not known yet; "" = no key assigned.
  const [shortcutKey, setShortcutKey] = useState<string | null>(null);

  useEffect(() => {
    void loadSettings().then((s) => {
      setSettings(s);
      if (s.deviceToken) {
        void fetchProjects(s).then(setProjects).catch(() => setProjects([]));
        trackEvent(s, "extension_opened");
      }
    });
    void hasValidConsent().then(setConsented);
    // authFetch clears the stored token on any 401; reflect that here so
    // every surface converges on the Connect screen when a session dies.
    const onStorage = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      if (area !== "local" || !("deviceToken" in changes)) return;
      const next = (changes.deviceToken?.newValue as string | undefined) ?? "";
      setSettings((prev) => (prev ? { ...prev, deviceToken: next } : prev));
      if (!next) {
        // An unsaved capture waits on its card and shows again on reconnect.
        setState((prev) => (prev === "confirm" || prev === "submitting" ? "confirm" : "idle"));
        setError(null);
        setSessionNotice("Your Nova session expired or was revoked — reconnect below.");
      }
    };
    chrome.storage.onChanged.addListener(onStorage);
    const recorder = recorderRef.current;
    return () => {
      chrome.storage.onChanged.removeListener(onStorage);
      recorder.release();
    };
  }, []);

  useEffect(() => {
    void assignedCaptureShortcut().then(setShortcutKey);
    return watchCaptureRequests(setShortcutRequest);
  }, []);

  // The panel was closed with a capture still unsaved: bring it back. Nothing
  // can be captured until this has answered, so it never replaces a new one.
  useEffect(() => {
    void loadPending().then((pending) => {
      if (pending) {
        setPending(pending);
        setState("confirm");
      }
      setRestored(true);
    });
  }, []);

  useEffect(() => {
    if (pending) void keepPending(pending);
  }, [pending]);

  // A notice about the shortcut is about the current screen; it goes with it.
  useEffect(() => setShortcutNotice(null), [state]);

  useEffect(() => {
    if (!shortcutRequest || !restored) return;
    const decision = decideShortcut(shortcutRequest, {
      consented,
      connected: settings ? settings.deviceToken !== "" : null,
      state,
      now: Date.now(),
    });
    if (decision.kind === "wait") return;
    setShortcutRequest(null);
    if (decision.kind === "capture") void onCapture(shortcutRequest);
    else setShortcutNotice(decision.notice);
    // onCapture only reads `settings`, which is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shortcutRequest, restored, consented, settings, state]);

  async function onCapture(request?: CaptureRequest) {
    if (!settings) return;
    setError(null);
    setSuccess(null);
    setState("capturing");
    trackEvent(settings, "instant_capture_started", { via: request ? "shortcut" : "button" });
    try {
      const captured = await captureActiveTab(settings.captureMode, request?.tabId);
      setPending(newPending(captured));
      setState("confirm");
    } catch (err) {
      setError((err as Error).message);
      trackEvent(settings, "capture_failed", { stage: "capture" });
      setState("idle");
    }
  }

  /** Ask the server which project this likely belongs to, and preselect it.
   * The user can always override; overrides are logged server-side. */
  async function refreshSuggestion(text: string, currentDraft: CaptureDraft | null) {
    if (!settings) return;
    const suggestions = await suggestProjectsPreview(settings, {
      intent_text: text.trim() || null,
      url: currentDraft?.page.url ?? null,
    });
    if (onScreen.current !== currentDraft) return;
    const top = suggestions[0] ?? null;
    setSuggestion(top);
    if (top) edit((p) => suggestProject(p, top.id));
  }

  async function onTalkStart() {
    setError(null);
    try {
      await recorderRef.current.start();
      setListening(true);
    } catch {
      setError("Microphone unavailable or permission denied — type instead.");
    }
  }

  async function onTalkStop() {
    if (!listening || !settings) return;
    setListening(false);
    const clip = await recorderRef.current.stop();
    if (!clip) return;
    setTranscribing(true);
    try {
      const { transcript } = await transcribeAudio(settings, clip);
      if (onScreen.current !== draft) return;
      // Transcript is editable text — append to whatever was already typed.
      // Read the current text, not the one from when the clip was sent: what
      // the user typed while it was being transcribed must stay.
      const join = (typed: string) => [typed.trim(), transcript].filter(Boolean).join(" ");
      // The transcript is kept with the capture: only its length and the edit
      // distance to the submitted text leave the panel (intent-input.ts).
      edit((p) => ({ intent: join(p.intent), transcripts: [...p.transcripts, transcript] }));
      void refreshSuggestion(join(intent), draft);
    } catch (err) {
      setError(
        err instanceof TranscriptionUnavailable
          ? err.message
          : (err as Error).message,
      );
    } finally {
      setTranscribing(false);
    }
  }

  function discardPending() {
    setPending(null);
    setSuggestion(null);
    void clearPending();
  }

  async function onSubmit() {
    if (!pending || !settings) return;
    setState("submitting");
    setError(null);
    const sending = readyToSend(pending);
    setPending(sending);
    try {
      // Kept before it is sent: if the panel closes now, the retry carries the
      // same key and Nova stores one capture, not two.
      await keepPending(sending);
      const body = toCreateMomentRequest(
        sending.draft,
        sending.intent,
        sending.projectId || null,
        // Nothing to report for a capture with neither voice nor instruction.
        sending.transcripts.length || sending.intent.trim()
          ? buildIntentInput(sending.transcripts, sending.intent)
          : undefined,
      );
      const created = await postMoment(settings, body, sending.key);
      const parts = [`Saved moment ${created.id.slice(0, 8)}…`];
      if (created.task) parts.push(`Task created: “${created.task.title}”`);
      setSuccess(parts.join(" "));
      discardPending();
      setState("idle");
    } catch (err) {
      setError((err as Error).message);
      trackEvent(settings, "capture_failed", { stage: "save" });
      setState("confirm");
    }
  }

  function onCancel() {
    recorderRef.current.release();
    setListening(false);
    discardPending();
    setState("idle");
  }

  async function onSettingsChange(next: ExtensionSettings) {
    setSettings(next);
    await saveSettings(next);
    if (next.deviceToken) {
      setSessionNotice(null);
      void fetchProjects(next).then(setProjects).catch(() => setProjects([]));
    }
  }

  async function onDisconnect() {
    if (!settings) return;
    await disconnect(settings);
    setSettings({ ...settings, deviceToken: "", accountEmail: "" });
    setProjects([]);
    setSessionNotice(null);
    // Signing out on purpose is not a lost session: leave nothing for whoever
    // connects next.
    discardPending();
    setState("idle");
  }

  // M4: consent gate — capture and live mode are unusable until accepted.
  if (consented === false) {
    return (
      <div className="panel">
        <h1>Nova Context</h1>
        <Onboarding
          onAccept={() => {
            void acceptConsent().then(() => {
              setConsented(true);
              if (settings) trackEvent(settings, "onboarding_completed");
            });
          }}
        />
      </div>
    );
  }
  if (consented === null || !restored) {
    return <div className="panel"><h1>Nova Context</h1></div>;
  }

  // M5: no account paired (or the session died) — everything else waits.
  if (settings && !settings.deviceToken) {
    return (
      <div className="panel">
        <h1>Nova Context</h1>
        <Connect
          settings={settings}
          onSettingsChange={onSettingsChange}
          notice={sessionNotice}
        />
      </div>
    );
  }

  return (
    <div className="panel">
      <h1>Nova Context</h1>

      {state === "idle" && (
        <>
          <button className="primary" onClick={() => void onCapture()}>
            Capture this page
          </button>
          {shortcutKey !== null && (
            <div className="muted-small">
              {shortcutKey
                ? `Shortcut: ${shortcutKey}`
                : "No keyboard shortcut assigned — set one at chrome://extensions/shortcuts"}
            </div>
          )}
          <button
            onClick={() => {
              setError(null);
              setSuccess(null);
              setState("live");
            }}
          >
            ● Start live session
          </button>
          {success && <div className="success">{success}</div>}
        </>
      )}

      {state === "live" && settings && (
        <LivePanel
          settings={settings}
          onExit={(message) => {
            setSuccess(message);
            setState("idle");
          }}
        />
      )}

      {state === "capturing" && <div>Capturing the visible tab…</div>}

      {(state === "confirm" || state === "submitting") && draft && (
        <>
          {draft.screenshotDataUrl ? (
            <img className="thumb" src={draft.screenshotDataUrl} alt="Captured tab" />
          ) : (
            <div className="meta">No screenshot available for this page.</div>
          )}
          <div className="meta">
            <strong>{draft.page.title || "Untitled page"}</strong>
            <br />
            {draft.page.url}
          </div>

          <label htmlFor="intent">Why does this matter? (speak or type)</label>
          <div className="row">
            <button
              className={listening ? "talking" : ""}
              onMouseDown={() => void onTalkStart()}
              onMouseUp={() => void onTalkStop()}
              onMouseLeave={() => listening && void onTalkStop()}
              onTouchStart={() => void onTalkStart()}
              onTouchEnd={() => void onTalkStop()}
              disabled={state === "submitting" || transcribing}
              title="Hold to talk"
            >
              {listening ? "● Listening… release to stop" : "🎤 Hold to talk"}
            </button>
            {transcribing && <span className="meta">Transcribing…</span>}
          </div>
          <div className="disclosure">
            Voice is transcribed by a cloud service (OpenAI Whisper). Audio is
            not stored. Typing works just as well.
          </div>
          <textarea
            id="intent"
            rows={3}
            placeholder="e.g. create a task to compare this with alternatives, for the pricing project"
            value={intent}
            onChange={(e) => edit(() => ({ intent: e.target.value }))}
            onBlur={() => void refreshSuggestion(intent, draft)}
            disabled={state === "submitting"}
          />

          <label htmlFor="project">Project</label>
          <select
            id="project"
            value={projectId}
            onChange={(e) => edit(() => ({ projectId: e.target.value }))}
            disabled={state === "submitting"}
          >
            <option value="">— none yet —</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {suggestion?.id === p.id
                  ? ` (suggested · ${Math.round(suggestion.confidence * 100)}%)`
                  : ""}
              </option>
            ))}
          </select>
          {suggestion && (
            <div className="meta">
              Suggested: {suggestion.name} — {suggestion.reason}
            </div>
          )}

          <div className="row">
            <button
              className="primary"
              onClick={() => void onSubmit()}
              // Saving now would store the note without what was just dictated.
              disabled={state === "submitting" || transcribing}
            >
              {state === "submitting" ? "Saving…" : "Save moment"}
            </button>
            <button onClick={onCancel} disabled={state === "submitting"}>
              Cancel
            </button>
          </div>
        </>
      )}

      {shortcutNotice && <div className="disclosure">{shortcutNotice}</div>}
      {error && <div className="error">{error}</div>}

      {settings && (
        <details className="settings">
          <summary>Settings</summary>
          <div>
            <div className="meta">
              Connected as <strong>{settings.accountEmail || "your account"}</strong>
            </div>
            <button onClick={() => void onDisconnect()}>
              Disconnect from this account
            </button>
            <label htmlFor="captureMode">Screenshots</label>
            <select
              id="captureMode"
              value={settings.captureMode}
              onChange={(e) =>
                void onSettingsChange({
                  ...settings,
                  captureMode: e.target.value as CaptureMode,
                })
              }
            >
              {CAPTURE_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <div className="disclosure">
              Screenshots are OCR-scanned server-side and sensitive regions
              (emails, cards, keys, codes…) are masked before storage. Use
              “Blur” or “Text only” for extra caution.
            </div>
            <label className="row">
              <input
                type="checkbox"
                checked={settings.strictRedaction}
                onChange={(e) =>
                  void onSettingsChange({ ...settings, strictRedaction: e.target.checked })
                }
              />
              Strict image redaction — if masking fails, don&apos;t store the
              screenshot at all
            </label>
            <button
              onClick={() => {
                trackEvent(settings, "consent_reset");
                discardPending();
                setState("idle");
                void resetConsent().then(() => setConsented(false));
              }}
            >
              Review / reset consent
            </button>
          </div>
        </details>
      )}
    </div>
  );
}
