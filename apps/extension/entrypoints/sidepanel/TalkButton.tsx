import type { LiveTalkPhase } from "../../utils/live-talk.js";

/** Hold to talk, with a mouse, a finger, a pen or the keyboard. The holding itself, and
 * closing the microphone whatever happens, is LiveTalk's. */
export function TalkButton({
  phase,
  blocked,
  label,
  listeningLabel,
  onStart,
  onStop,
}: {
  phase: LiveTalkPhase;
  blocked: boolean;
  label: string;
  listeningLabel: string;
  onStart: () => void;
  onStop: () => void;
}) {
  return (
    <div className="row">
      <button
        className={`talk${phase === "listening" ? " talking" : ""}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          // Capture: the release arrives even if the pointer left the button.
          e.currentTarget.setPointerCapture(e.pointerId);
          onStart();
        }}
        onPointerUp={onStop}
        onPointerCancel={onStop}
        onKeyDown={(e) => {
          if ((e.key === " " || e.key === "Enter") && !e.repeat) onStart();
        }}
        onKeyUp={(e) => {
          if (e.key === " " || e.key === "Enter") onStop();
        }}
        onBlur={onStop}
        onContextMenu={(e) => e.preventDefault()}
        // Not `disabled`: that drops the focus, and a keyboard user would have
        // to find the button again after every question.
        aria-disabled={blocked}
        title="Hold to talk"
      >
        {phase === "listening" ? listeningLabel : label}
      </button>
      {phase === "starting" && <span className="meta">Opening the microphone…</span>}
      {phase === "transcribing" && <span className="meta">Transcribing…</span>}
    </div>
  );
}
