import { buildIntentInput, editDistance, type IntentInput } from "@nova/schema";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { collectAsrQualityInputs, computeAsrQuality } from "../../src/ops/asr-quality.js";
import { runAlphaReport } from "../../src/ops/report.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * ASR-quality instrumentation (migration 0021, ROADMAP Horizon 2 risk) and
 * the `asr_quality` block of ops:report, against real Postgres. Captures go
 * through the real API (validation, pre-redaction length, consistency
 * check, analytics off-switch); transcription calls and out-of-window rows
 * are seeded with the same SQL shape the routes write. Every aggregate is
 * scoped to this suite's users. Recording is fire-and-forget, so assertions
 * on the table poll.
 */
const databaseUrl = process.env.DATABASE_URL;

/** Postgres percentile_cont, for expected values. */
function percentileCont(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const pos = p * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

describe.skipIf(!databaseUrl)("ASR quality (ROADMAP Horizon 2 risk)", () => {
  let app: FastifyInstance;
  let appOff: FastifyInstance;
  let db: pg.Pool;
  let alice: TestUser;
  let bob: TestUser;
  let synthId: string;
  const stamp = Date.now();
  const SECRET = `asr secret page text ${stamp}`;
  const HEAVY_ASR = "uh hmm";
  const HEAVY_FINAL = "call Dana tomorrow";
  const REDACTED_INTENT = `email bob${stamp}@example.com about pricing`;
  const ids: Record<string, string> = {};

  async function capture(
    user: TestUser,
    intent: string | null,
    intentInput?: unknown,
    target: FastifyInstance | null = null,
  ): Promise<string> {
    const payload = {
      source_mode: "instant_capture",
      source_meta: { url: "https://example.com/asr", title: "ASR" },
      extracted_text: SECRET,
      ...(intent ? { intent_text: intent } : {}),
      ...(intentInput ? { intent_input: intentInput } : {}),
    };
    const res = target
      ? await target.inject({
          method: "POST",
          url: "/v1/context/moments",
          payload,
          headers: { authorization: `Bearer ${user.token}` },
        })
      : await user.inject({ method: "POST", url: "/v1/context/moments", payload });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function rowFor(momentId: string) {
    const { rows } = await db.query<{
      user_id: string;
      voice_clips: number;
      asr_chars: number;
      final_chars: number;
      edit_distance: number;
    }>(
      `SELECT user_id, voice_clips, asr_chars, final_chars, edit_distance
       FROM moment_intent_inputs WHERE moment_id = $1`,
      [momentId],
    );
    return rows[0] ?? null;
  }

  async function eventually(check: () => Promise<void>, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await check();
        return;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  async function seedTranscription(userId: string, chars: number, ageDays = 0): Promise<void> {
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail, created_at)
       VALUES ($1, 'transcription', $2, now() - make_interval(days => $3))`,
      [
        userId,
        JSON.stringify({ provider: "openai", audio_bytes: 1000, transcript_chars: chars }),
        ageDays,
      ],
    );
  }

  const scope = () => [alice.userId, bob.userId, synthId];

  beforeAll(async () => {
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({ DATABASE_URL: databaseUrl, NOVA_RATE_LIMIT_PREFIX: `test-asr-${stamp}` }),
    });
    await app.ready();
    appOff = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-asr-off-${stamp}`,
        NOVA_ANALYTICS: "off",
      }),
    });
    await appOff.ready();
    db = new pg.Pool({ connectionString: databaseUrl, max: 3 });

    alice = await createUser(app, `asr-alice-${stamp}@example.test`);
    bob = await createUser(app, `asr-bob-${stamp}@example.test`);

    // Alice, through the API.
    ids.untouched = await capture(
      alice,
      "follow up with Acme",
      buildIntentInput(["follow up with Acme"], "follow up with Acme"),
    );
    ids.corrected = await capture(
      alice,
      "follow up with Acme",
      buildIntentInput(["follow up with Akmee"], "follow up with Acme"),
    );
    ids.heavy = await capture(alice, HEAVY_FINAL, buildIntentInput([HEAVY_ASR], HEAVY_FINAL));
    ids.discarded = await capture(alice, null, buildIntentInput(["garbled noise"], ""));
    ids.typed = await capture(alice, "typed task here", buildIntentInput([], "typed task here"));
    ids.oldClient = await capture(alice, "old client instruction");
    // Claims ASR text without any clip: dropped, capture still succeeds.
    ids.inconsistent = await capture(alice, "typed bad report", {
      voice_clips: 0,
      asr_chars: 5,
      edit_distance: 16,
    });
    ids.redacted = await capture(
      alice,
      REDACTED_INTENT,
      buildIntentInput([REDACTED_INTENT], REDACTED_INTENT),
    );
    // Bob: one voice capture, sent as transcribed.
    ids.bob = await capture(bob, "save this", buildIntentInput(["save this"], "save this"));

    // Out of the 14-day window (seeded at 20 days).
    const old = await db.query<{ id: string }>(
      `INSERT INTO context_moments (user_id, source_mode, extracted_text, intent_text, captured_at, created_at)
       VALUES ($1, 'instant_capture', $2, 'old voice', now() - interval '20 days', now() - interval '20 days')
       RETURNING id`,
      [alice.userId, SECRET],
    );
    ids.old = old.rows[0]!.id;
    await db.query(
      `INSERT INTO moment_intent_inputs (moment_id, user_id, voice_clips, asr_chars, final_chars, edit_distance)
       VALUES ($1, $2, 1, 9, 9, 9)`,
      [ids.old, alice.userId],
    );

    // Synthetic account: one voice capture and one transcription call.
    const synth = await db.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1) RETURNING id`,
      [`asr-synth-${stamp}@alpha.local`],
    );
    synthId = synth.rows[0]!.id;
    const synthMoment = await db.query<{ id: string }>(
      `INSERT INTO context_moments (user_id, source_mode, extracted_text, intent_text)
       VALUES ($1, 'instant_capture', $2, 'synthetic') RETURNING id`,
      [synthId, SECRET],
    );
    await db.query(
      `INSERT INTO moment_intent_inputs (moment_id, user_id, voice_clips, asr_chars, final_chars, edit_distance)
       VALUES ($1, $2, 1, 9, 9, 0)`,
      [synthMoment.rows[0]!.id, synthId],
    );
    await seedTranscription(synthId, 9);

    // Transcription calls: Alice 3 in window (one empty) + 1 outside; Bob 1 failure.
    await seedTranscription(alice.userId, 19);
    await seedTranscription(alice.userId, 20);
    await seedTranscription(alice.userId, 0);
    await seedTranscription(alice.userId, 9, 20);
    await db.query(
      `INSERT INTO product_events (user_id, event, props) VALUES ($1, 'transcription_failed', '{}')`,
      [bob.userId],
    );

    // Wait for the fire-and-forget writes before aggregating.
    await eventually(async () => {
      for (const k of ["untouched", "corrected", "heavy", "discarded", "typed", "redacted", "bob"]) {
        expect(await rowFor(ids[k]!)).not.toBeNull();
      }
    });
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = $1`, [synthId]).catch(() => undefined);
    await db?.end();
    await app?.close();
    await appOff?.close();
  });

  it("stores counters per capture, with the length measured before redaction", async () => {
    expect(await rowFor(ids.untouched!)).toMatchObject({
      user_id: alice.userId,
      voice_clips: 1,
      asr_chars: 19,
      final_chars: 19,
      edit_distance: 0,
    });
    expect(await rowFor(ids.corrected!)).toMatchObject({ asr_chars: 20, edit_distance: 2 });
    expect(await rowFor(ids.typed!)).toMatchObject({
      voice_clips: 0,
      asr_chars: 0,
      final_chars: 15,
      edit_distance: 15,
    });
    expect(await rowFor(ids.discarded!)).toMatchObject({ final_chars: 0, edit_distance: 13 });

    const stored = await db.query<{ intent_text: string }>(
      `SELECT intent_text FROM context_moments WHERE id = $1`,
      [ids.redacted],
    );
    expect(stored.rows[0]!.intent_text).not.toBe(REDACTED_INTENT); // redaction ran
    expect(await rowFor(ids.redacted!)).toMatchObject({
      final_chars: REDACTED_INTENT.length,
      edit_distance: 0,
    });
  });

  it("drops inconsistent reports and older clients without failing the capture", async () => {
    expect(await rowFor(ids.inconsistent!)).toBeNull();
    expect(await rowFor(ids.oldClient!)).toBeNull();
    const distanceTooLarge = await capture(alice, "abc", {
      voice_clips: 1,
      asr_chars: 2,
      edit_distance: 9,
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(await rowFor(distanceTooLarge)).toBeNull();
    await db.query(`DELETE FROM context_moments WHERE id = $1`, [distanceTooLarge]);
  });

  it("rejects malformed reports (strict schema: no text field, integers only)", async () => {
    for (const intent_input of [
      { voice_clips: 1, asr_chars: 3, edit_distance: 0, transcript: "leak" },
      { voice_clips: 1.5, asr_chars: 3, edit_distance: 0 },
      { voice_clips: -1, asr_chars: 3, edit_distance: 0 },
    ]) {
      const res = await alice.inject({
        method: "POST",
        url: "/v1/context/moments",
        payload: { source_mode: "instant_capture", intent_text: "x", intent_input },
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it("records nothing with analytics off", async () => {
    const id = await capture(alice, "off switch", buildIntentInput(["off switch"], "off switch"), appOff);
    await new Promise((r) => setTimeout(r, 200));
    expect(await rowFor(id)).toBeNull();
    await db.query(`DELETE FROM context_moments WHERE id = $1`, [id]);
  });

  it("aggregates the window into asr_quality", async () => {
    const r = await computeAsrQuality(db, { days: 14, userIds: scope() });
    const ratios = [
      0, // untouched
      2 / 20, // corrected
      editDistance(HEAVY_ASR, HEAVY_FINAL) / HEAVY_FINAL.length, // heavy
      1, // discarded
      0, // redacted, sent as transcribed
      0, // bob
    ];
    expect(r.transcription).toEqual({
      calls: 3,
      failed: 1,
      failure_rate: 0.25,
      empty_transcripts: 1,
      empty_rate: 0.333,
    });
    expect(r.captures).toEqual({
      instrumented: 7,
      typed: 1,
      voice: 6,
      voice_share: Math.round((6 / 7) * 1000) / 1000,
      uninstrumented_with_intent: 2, // old client + dropped inconsistent report
    });
    expect(r.corrections.sample).toBe(6);
    expect(r.corrections.untouched_share).toBe(0.5);
    expect(r.corrections.heavy_share).toBe(0.333); // heavy + discarded
    expect(r.corrections.discarded).toBe(1);
    expect(r.corrections.correction_ratio_p50).toBe(
      Math.round(percentileCont(ratios, 0.5) * 1000) / 1000,
    );
    expect(r.corrections.correction_ratio_p75).toBe(
      Math.round(percentileCont(ratios, 0.75) * 1000) / 1000,
    );
    expect(r.users).toEqual({ tried_voice: 2, voice_captures: 2 });
    expect(r.insufficient_data).toBe(false);
  });

  it("respects the window, the reference time and synthetic exclusions", async () => {
    const wide = await collectAsrQualityInputs(db, { days: 30, userIds: scope() });
    expect(wide.voice_captures).toBe(7); // + the 20-day-old one
    expect(wide.transcription_calls).toBe(4);

    const past = await collectAsrQualityInputs(db, {
      days: 14,
      userIds: scope(),
      now: new Date(Date.now() - 15 * 86_400_000),
    });
    expect(past.voice_captures).toBe(1); // only the 20-day-old capture
    expect(past.transcription_calls).toBe(1);

    const withSynth = await collectAsrQualityInputs(db, {
      days: 14,
      userIds: scope(),
      includeSynthetic: true,
    });
    expect(withSynth.voice_captures).toBe(7);
    expect(withSynth.transcription_calls).toBe(4);
    expect(withSynth.users_tried_voice).toBe(3);
  });

  it("is part of the account export and cascades with the moment", async () => {
    const res = await alice.inject({ method: "GET", url: "/v1/export/account" });
    expect(res.statusCode).toBe(200);
    const exported = res.json().moment_intent_inputs as Array<Record<string, unknown>>;
    const mine = exported.find((r) => r.moment_id === ids.corrected);
    expect(mine).toMatchObject({ voice_clips: 1, asr_chars: 20, edit_distance: 2 });
    expect(Object.keys(mine!).sort()).toEqual(
      ["asr_chars", "created_at", "edit_distance", "final_chars", "moment_id", "voice_clips"],
    );

    const del = await alice.inject({ method: "DELETE", url: `/v1/context/moments/${ids.typed}` });
    expect(del.statusCode).toBeLessThan(300);
    expect(await rowFor(ids.typed!)).toBeNull();
  });

  it("ops:report carries asr_quality and no instruction text", async () => {
    const report = await runAlphaReport(db, { days: 14 });
    expect(report.asr_quality).toBeDefined();
    expect(report.asr_quality.corrections.heavy_threshold).toBe(0.5);
    const json = JSON.stringify(report.asr_quality);
    for (const text of ["follow up with Acme", HEAVY_FINAL, REDACTED_INTENT, SECRET]) {
      expect(json).not.toContain(text);
    }
    for (const id of Object.values(ids)) expect(json).not.toContain(id);
  });
});

// Type-level guard: the stored shape is exactly what the client may send.
const _shape: IntentInput = { voice_clips: 0, asr_chars: 0, edit_distance: 0 };
void _shape;
