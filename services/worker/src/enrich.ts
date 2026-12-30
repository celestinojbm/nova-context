import {
  localEnrichmentDraft,
  suggestProjects,
} from "@nova/context-engine";
import type {
  AnthropicEnricher,
  EmbeddingProvider,
} from "@nova/model-router";
import type {
  EnrichmentDraft,
  EnrichmentResult,
  ParsedIntent,
} from "@nova/schema";
import type pg from "pg";
import { log } from "./log.js";
import { writeMomentFacts } from "./memory/write-facts.js";

/**
 * Enrichment pipeline (M2). Status transitions on context_moments:
 *   pending → processing → completed | failed (final attempt only)
 * Writes: summary, entities (+mentions), enrichment jsonb (tags, priority,
 * candidates, project candidates), refined intent, proposed actions rows,
 * and an embedding when a provider is configured. Every leg degrades: no
 * LLM → local heuristics; no embedder, or one that fails on every attempt →
 * no vector, still 'completed'.
 */

export interface EnrichDeps {
  enricher: AnthropicEnricher | null;
  embedder: EmbeddingProvider | null;
  /** 'local' stores product events; 'off' drops them (M4 analytics). */
  analytics?: "local" | "off";
  /** M20a: write heuristic facts into memory_items (flag NOVA_MEMORY_FACTS). */
  memoryFacts?: boolean;
}

function trackEvent(
  db: pg.Pool,
  deps: EnrichDeps,
  userId: string,
  event: string,
  props: Record<string, unknown>,
): void {
  if (deps.analytics === "off") return;
  void db
    .query(`INSERT INTO product_events (user_id, event, props) VALUES ($1, $2, $3)`, [
      userId,
      event,
      JSON.stringify(props),
    ])
    .catch(() => {/* analytics never break enrichment */});
}

interface MomentForEnrichment {
  id: string;
  user_id: string;
  project_id: string | null;
  source_meta: Record<string, unknown>;
  extracted_text: string | null;
  intent_text: string | null;
  intent_parsed: ParsedIntent | null;
}

export async function markProcessing(db: pg.Pool, momentId: string): Promise<void> {
  await db.query(
    `UPDATE context_moments SET enrichment_status = 'processing' WHERE id = $1`,
    [momentId],
  );
}

export async function markFailed(
  db: pg.Pool,
  momentId: string,
  userId: string,
  error: string,
  code = "enrichment_failed",
): Promise<void> {
  await db.query(
    `UPDATE context_moments
     SET enrichment_status = 'failed', enrichment_error = $2,
         enrichment_error_code = $3, enrichment_wait_reason = NULL
     WHERE id = $1`,
    [momentId, error.slice(0, 1000), code.slice(0, 64)],
  );
  await db.query(
    `INSERT INTO audit_log (user_id, event_type, subject_kind, subject_id, detail)
     VALUES ($1, 'enrichment.failed', 'moment', $2, $3)`,
    [userId, momentId, JSON.stringify({ error: error.slice(0, 300) })],
  );
  void db
    .query(`INSERT INTO product_events (user_id, event, props) VALUES ($1, 'enrichment_failed', '{}')`, [userId])
    .catch(() => {/* analytics never break failure marking */});
}

export async function enrichMoment(
  db: pg.Pool,
  deps: EnrichDeps,
  momentId: string,
  /** No retry follows: a vector that cannot be made no longer holds back the
   * summary, tags and suggestions that are ready. */
  lastAttempt = false,
): Promise<EnrichmentResult> {
  const { rows } = await db.query<MomentForEnrichment>(
    `SELECT id, user_id, project_id, source_meta, extracted_text, intent_text, intent_parsed
     FROM context_moments WHERE id = $1`,
    [momentId],
  );
  const moment = rows[0];
  if (!moment) throw new Error(`moment ${momentId} not found`);

  await markProcessing(db, momentId);

  const hasTask =
    (await db.query("SELECT 1 FROM tasks WHERE moment_id = $1 LIMIT 1", [momentId]))
      .rowCount! > 0;

  const localInput = {
    extractedText: moment.extracted_text,
    intentText: moment.intent_text,
    intent: moment.intent_parsed,
    sourceMeta: moment.source_meta,
    hasTask,
  };

  // 1. Draft: LLM when configured, local heuristics as draft-of-record
  //    otherwise or on LLM failure.
  let draft: EnrichmentDraft;
  if (deps.enricher) {
    try {
      draft = await deps.enricher.enrich({
        title: (moment.source_meta["title"] as string | undefined) ?? null,
        url: (moment.source_meta["url"] as string | undefined) ?? null,
        extractedText: moment.extracted_text,
        intentText: moment.intent_text,
      });
    } catch {
      draft = localEnrichmentDraft(localInput);
    }
  } else {
    draft = localEnrichmentDraft(localInput);
  }

  // 1b. The vector, before anything is written: a failure here is retried,
  //     and a retry must not find half a result.
  let vector: number[] | null = null;
  if (deps.embedder) {
    const embedText = [
      moment.source_meta["title"],
      draft.summary,
      moment.intent_text,
      (moment.extracted_text ?? "").slice(0, 8000),
    ]
      .filter(Boolean)
      .join("\n");
    try {
      vector = await deps.embedder.embed(embedText);
    } catch (err) {
      if (!lastAttempt) throw err;
      log.warn(
        { moment_id: momentId, error_class: (err as Error)?.name },
        "embedding unavailable; enriched without it",
      );
    }
  }

  // 2. Refine the stored intent when the LLM reclassified it. The heuristic
  //    parse from capture time is kept otherwise (never degrade stored data),
  //    and so is whatever the user corrected while the model was thinking.
  if (
    draft.provider === "llm" &&
    draft.refined_action_type &&
    moment.intent_parsed &&
    draft.refined_action_type !== moment.intent_parsed.action_type
  ) {
    const refined: ParsedIntent = {
      ...moment.intent_parsed,
      action_type: draft.refined_action_type,
      priority_guess: draft.priority_signal,
      parser: "llm",
      model: draft.model,
    };
    await db.query(
      `UPDATE context_moments SET intent_parsed = $1
       WHERE id = $2 AND intent_text IS NOT DISTINCT FROM $3 AND intent_parsed = $4::jsonb`,
      [
        JSON.stringify(refined),
        momentId,
        moment.intent_text,
        JSON.stringify(moment.intent_parsed),
      ],
    );
  }

  // 3. Entities: upsert + mention edges. One statement, gated on the moment
  //    still existing: a delete running alongside enrichment must not leave
  //    behind an entity holding a name from the deleted capture.
  for (const entity of draft.entities) {
    const normalized = entity.name.toLowerCase().trim();
    if (!normalized) continue;
    await db.query(
      `WITH live AS (
         SELECT id, user_id FROM context_moments WHERE id = $1 FOR KEY SHARE
       ), entity AS (
         INSERT INTO entities (user_id, kind, name, normalized)
         SELECT user_id, $2::text, $3::text, $4::text FROM live
         ON CONFLICT (user_id, kind, normalized) DO UPDATE SET name = entities.name
         RETURNING id
       )
       INSERT INTO entity_mentions (moment_id, entity_id, confidence)
       SELECT live.id, entity.id, $5::real FROM live, entity
       ON CONFLICT (moment_id, entity_id) DO NOTHING`,
      [momentId, entity.kind, entity.name, normalized, draft.provider === "llm" ? 0.8 : 0.5],
    );
  }

  // 4. Action candidates → proposed actions (approval queue). Model-suggested
  //    work is NEVER auto-executed regardless of tier (docs/ACTION_ENGINE.md);
  //    a human approves it in the web app. Deduped per moment+title. The
  //    project is the one the moment has NOW: the user may have linked another.
  for (const candidate of draft.action_candidates) {
    await db.query(
      `INSERT INTO actions (user_id, moment_id, project_id, action_type, risk_tier, status, payload)
       SELECT m.user_id, m.id, m.project_id, $2::text, $3, 'proposed', $4
       FROM (SELECT * FROM context_moments WHERE id = $1 FOR SHARE) m
       WHERE NOT EXISTS (
         SELECT 1 FROM actions
         WHERE moment_id = $1 AND action_type = $2 AND payload->>'title' = $5
       )`,
      [
        momentId,
        candidate.action_type,
        candidate.risk_tier,
        JSON.stringify({
          title: candidate.title,
          detail: candidate.detail,
          priority: draft.priority_signal,
          proposed_by: draft.provider,
        }),
        candidate.title,
      ],
    );
  }

  if (draft.action_candidates.length > 0) {
    trackEvent(db, deps, moment.user_id, "action_proposed", {
      count: draft.action_candidates.length,
      provider: draft.provider,
    });
  }

  // 5. Project candidates (rule scoring shared with the API).
  const projectCandidates = await suggestProjects(db, moment.user_id, {
    projectHint: moment.intent_parsed?.project_hint ?? null,
    url: (moment.source_meta["url"] as string | undefined) ?? null,
  });

  // 5b. M20a facts (flagged). Local heuristics only; never an LLM. Skips
  //     moments whose redaction is still pending. Never fails enrichment.
  if (deps.memoryFacts) {
    try {
      await writeMomentFacts(db, momentId);
    } catch (err) {
      // memory extraction must not break enrichment, but log it (review #25)
      console.warn("[m20a] writeMomentFacts failed", { momentId, err: (err as Error)?.message });
    }
  }

  // 6. Embedding (optional). One vector per moment; replaces prior versions.
  const embedded = vector !== null;
  if (deps.embedder && vector) {
    await db.query(
      `DELETE FROM embeddings WHERE owner_kind = 'moment' AND owner_id = $1`,
      [momentId],
    );
    // embeddings.owner_id has no FK (polymorphic), so nothing else stops a
    // vector of a capture deleted meanwhile from being stored.
    await db.query(
      `INSERT INTO embeddings (user_id, owner_kind, owner_id, model, embedding)
       SELECT user_id, 'moment', id, $2::text, $3::vector
       FROM context_moments WHERE id = $1 FOR KEY SHARE`,
      [momentId, deps.embedder.model, `[${vector.join(",")}]`],
    );
  }

  // 7. Finalize.
  const result: EnrichmentResult = {
    tags: draft.tags,
    priority_signal: draft.priority_signal,
    action_candidates: draft.action_candidates,
    project_candidates: projectCandidates.map((p) => ({
      id: p.id,
      name: p.name,
      confidence: p.confidence,
    })),
    provider: draft.provider,
    model: draft.model,
    embedded,
  };
  // M10 enrichment versioning: history is never overwritten. Every run
  // appends an immutable version row (provider/model/created_at); the
  // moment's summary/enrichment columns stay the CURRENT pointer, which
  // the API can move to any recorded version. Version content is derived
  // from already-redacted moment data — nothing unredacted can enter here.
  await db.query(
    `INSERT INTO enrichment_versions (moment_id, user_id, version, summary, enrichment, provider, model)
     SELECT $1, $2,
            coalesce((SELECT max(version) FROM enrichment_versions WHERE moment_id = $1), 0) + 1,
            $3, $4, $5, $6`,
    [momentId, moment.user_id, draft.summary, JSON.stringify(result), draft.provider, draft.model ?? null],
  );
  await db.query(
    `UPDATE context_moments
     SET summary = $1, enrichment = $2, enrichment_status = 'completed',
         enrichment_error = NULL, enrichment_error_code = NULL,
         enrichment_wait_reason = NULL, enrichment_expires_at = NULL, enriched_at = now()
     WHERE id = $3`,
    [draft.summary, JSON.stringify(result), momentId],
  );
  await db.query(
    `INSERT INTO audit_log (user_id, event_type, subject_kind, subject_id, detail)
     VALUES ($1, 'enrichment.completed', 'moment', $2, $3)`,
    [
      moment.user_id,
      momentId,
      JSON.stringify({
        provider: draft.provider,
        embedded,
        entities: draft.entities.length,
        candidates: draft.action_candidates.length,
      }),
    ],
  );
  return result;
}
