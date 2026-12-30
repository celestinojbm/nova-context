import { useEffect, useRef, useState } from "react";
import { transcribeAudio, type ExtensionSettings } from "../../utils/api.js";
import { LiveTalk, type LiveTalkPhase } from "../../utils/live-talk.js";
import { PushToTalkRecorder } from "../../utils/voice.js";
import { TalkButton } from "./TalkButton.js";

/** A note can be longer than a question. */
const NOTE_MAX_MS = 5 * 60_000;

/** Speaking the note of a capture. It lives on the capture's card: when the card goes (saved,
 * cancelled, signed out), the microphone closes with it and a late transcript is dropped. */
export function DictateNote({
  settings,
  disabled,
  onPhase,
  onTranscript,
  onProblem,
}: {
  settings: ExtensionSettings;
  disabled: boolean;
  onPhase: (phase: LiveTalkPhase) => void;
  onTranscript: (transcript: string) => void;
  onProblem: (message: string | null) => void;
}) {
  const [phase, setPhase] = useState<LiveTalkPhase>("idle");
  const talkRef = useRef<LiveTalk | null>(null);
  // The transcript arrives seconds later: it must meet the card as it is then.
  const now = useRef({ settings, onPhase, onTranscript, onProblem });
  now.current = { settings, onPhase, onTranscript, onProblem };

  useEffect(() => {
    const talk = new LiveTalk({
      recorder: new PushToTalkRecorder(),
      transcribe: async (clip) => (await transcribeAudio(now.current.settings, clip)).transcript,
      onPhase: (next) => {
        setPhase(next);
        now.current.onPhase(next);
      },
      onTranscript: (transcript) => now.current.onTranscript(transcript),
      onNotice: (message) => now.current.onProblem(message),
      maxMs: NOTE_MAX_MS,
    });
    talkRef.current = talk;
    return () => {
      talk.dispose();
      now.current.onPhase("idle");
    };
  }, []);

  const blocked = disabled || phase === "transcribing";
  return (
    <TalkButton
      phase={phase}
      blocked={blocked}
      label="🎤 Hold to talk"
      listeningLabel="● Listening… release to stop"
      onStart={() => {
        if (blocked) return;
        onProblem(null);
        void talkRef.current?.press();
      }}
      onStop={() => void talkRef.current?.release()}
    />
  );
}
