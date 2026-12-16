-- ASR-quality instrumentation (docs/ROADMAP.md Horizon 2 risk: "ASR quality
-- on accented/noisy speech breaks the spine interaction").
--
-- One row per capture whose client reported how the instruction was
-- produced (packages/schema/src/intent-input.ts). Counters only: never the
-- transcript, never the instruction.
--
--   voice_clips    push-to-talk clips transcribed into the instruction
--                  (0 = typed only)
--   asr_chars      length of the ASR text the client inserted
--   final_chars    trimmed length of the instruction the server received,
--                  BEFORE capture-time redaction (computed server-side)
--   edit_distance  Levenshtein distance between the ASR text and the
--                  submitted instruction (client-computed, server-checked)
--
-- Written only when product analytics are on (NOVA_ANALYTICS), like
-- moment_retrievals. Older clients send nothing and have no row. Cascades
-- with the moment and with the account. Additive; rollback:
-- services/api/migrations/rollback/0021_moment_intent_inputs.down.sql

CREATE TABLE IF NOT EXISTS moment_intent_inputs (
  moment_id     uuid PRIMARY KEY REFERENCES context_moments(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  voice_clips   integer NOT NULL CHECK (voice_clips >= 0),
  asr_chars     integer NOT NULL CHECK (asr_chars >= 0),
  final_chars   integer NOT NULL CHECK (final_chars >= 0),
  edit_distance integer NOT NULL CHECK (edit_distance >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (voice_clips > 0 OR asr_chars = 0),
  CHECK (edit_distance <= greatest(asr_chars, final_chars)),
  CHECK (edit_distance >= abs(asr_chars - final_chars))
);

CREATE INDEX IF NOT EXISTS idx_moment_intent_inputs_user
  ON moment_intent_inputs (user_id, created_at);
