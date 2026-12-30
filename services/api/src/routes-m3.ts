import { randomUUID } from "node:crypto";
import { redactDeep, redactUrl } from "@nova/context-engine";
import type { LiveQaProvider } from "@nova/model-router";
import {
  liveAnswerRatingRequestSchema,
  liveAnswerRequestSchema,
  type ContextMoment,
  type LiveAnswerResponse,
  type LiveAnswerResult,
} from "@nova/schema";
import type { FastifyInstance } from "fastify";
import { requireAuth } from "./auth/plugin.js";
import { redactFrames } from "./image-redaction.js";
import type { Analytics } from "./analytics.js";
import { deleteOrphanEntities } from "./orphan-entities.js";
import type { OcrEngine } from "@nova/context-engine/visual-redaction";
import type { MediaService } from "./media/media-service.js";
import type pg from "pg";
import { z } from "zod";

export interface M3RouteDeps {
  db: pg.Pool;
  liveQa: LiveQaProvider | null;
  redactionOn: boolean;
  /** M7: OCR engine for frame masking; null = image redaction off. */
  ocr: OcrEngine | null;
  /** M8: media pipeline (null = unavailable). */
  media: MediaService | null;
  momentColumns: string;
  rowToMoment: (row: never) => ContextMoment;
  analytics: Analytics;
}

export function registerM3Routes(app: FastifyInstance, deps: M3RouteDeps): void {
  const { db, liveQa, redactionOn, ocr, media, momentColumns, analytics } = deps;
  const rowToMoment = deps.rowToMoment as (row: unknown) => ContextMoment;

  /**
   * Live Q&A (M3). Stateless: the client sends a minimized slice of its
   * local live buffer with each question; nothing is stored server-side.
   * Text context is redacted BEFORE it reaches the provider. Audit records
   * that a Q&A happened — sizes only, never content.
   */
  app.post("/v1/live/answers", async (req, reply) => {
    if (!liveQa) {
      return reply.code(503).send({
        error: "live_qa_unavailable",
        message:
          "Live Q&A needs ANTHROPIC_API_KEY with NOVA_LIVE_QA=auto on the API.",
      });
    }
    const parsed = liveAnswerRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    const userId = requireAuth(req).userId;
    // Redact all text legs of the context, then (M7) OCR-box mask the frames
    // themselves. A frame that cannot be redacted is DROPPED — unredacted
    // pixels never reach the model.
    const textRedacted = redactionOn
      ? {
          question: parsed.data.question,
          context: {
            ...parsed.data.context,
            url: parsed.data.context.url
              ? redactUrl(parsed.data.context.url)
              : parsed.data.context.url,
            title: parsed.data.context.title
              ? redactDeep(parsed.data.context.title)
              : parsed.data.context.title,
            text_snippets: redactDeep(parsed.data.context.text_snippets),
            recent_qa: redactDeep(parsed.data.context.recent_qa),
          },
        }
      : parsed.data;
    const frameResult = await redactFrames(textRedacted.context.frames, ocr);
    const request = {
      ...textRedacted,
      context: { ...textRedacted.context, frames: frameResult.frames },
    };

    try {
      const answer: LiveAnswerResponse = await liveQa.answer(request);
      await db.query(
        `INSERT INTO audit_log (user_id, event_type, detail)
         VALUES ($1, 'live.qa', $2)`,
        [
          userId,
          JSON.stringify({
            frames: request.context.frames.length,
            snippets: request.context.text_snippets.length,
            image_redaction: frameResult.redacted ? "applied" : "skipped",
            frames_masked_regions: frameResult.masked,
            frames_dropped: frameResult.dropped,
            grounding: answer.grounding,
            model: answer.model,
          }),
        ],
      );
      const answerId = analytics.enabled ? randomUUID() : null;
      analytics.track(userId, "live_question_asked", {
        ...(answerId ? { answer_id: answerId } : {}),
        grounding: answer.grounding,
        frames: request.context.frames.length,
        // Thesis 2 latency (ops/live-bar.ts): ms since the API received the
        // request headers: body upload, frame redaction and the model call.
        latency_ms: Math.round(reply.elapsedTime),
      });
      const result: LiveAnswerResult = { ...answer, answer_id: answerId };
      return result;
    } catch (err) {
      req.log.error({ err }, "live qa failed");
      return reply.code(502).send({ error: "live_qa_failed" });
    }
  });

  /**
   * Thumbs-up/down on one live answer (MVP_SCOPE §1, Thesis 2: user-rated
   * groundedness). Stores the rating only: the question and the answer are not
   * kept server-side. Rating again replaces the previous one. 404 for an
   * answer that is not the caller's, or was never recorded (analytics off).
   */
  app.post("/v1/live/answers/:id/rating", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const userId = requireAuth(req).userId;
    const body = liveAnswerRatingRequestSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });

    // Lowercase: the id is matched as text, and uuids are case-insensitive.
    const found = await analytics.rateLiveAnswer(
      userId,
      params.data.id.toLowerCase(),
      body.data.rating,
    );
    if (!found) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });

  /**
   * Export (M3): every saved Context Moment with its tasks and actions, as
   * a single JSON document. User-owned data, out in one request.
   */
  app.get("/v1/export", async (req, reply) => {
    // Outside years 1–9999, toISOString() writes a year Postgres rejects (a 500).
    const day = z.coerce.date().refine((d) => d.getUTCFullYear() >= 1 && d.getUTCFullYear() <= 9999);
    const query = z
      .object({
        project_id: z.string().uuid().optional(),
        from: day.optional(),
        to: day.optional(),
      })
      .safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_request" });
    const userId = requireAuth(req).userId;

    const momentConditions = ["user_id = $1"];
    const momentParams: unknown[] = [userId];
    if (query.data.project_id) {
      momentParams.push(query.data.project_id);
      momentConditions.push(`project_id = $${momentParams.length}`);
    }
    if (query.data.from) {
      momentParams.push(query.data.from.toISOString());
      momentConditions.push(`captured_at >= $${momentParams.length}`);
    }
    if (query.data.to) {
      momentParams.push(query.data.to.toISOString());
      momentConditions.push(`captured_at <= $${momentParams.length}`);
    }

    // Tasks and actions follow the same scope as the moments: an export of one
    // project must not carry the titles and notes of the others.
    const scope = (table: string) => {
      const conditions = [`${table}.user_id = $1`];
      const params: unknown[] = [userId];
      const add = (value: unknown) => params.push(value);
      if (query.data.project_id) {
        conditions.push(`${table}.project_id = $${add(query.data.project_id)}`);
      }
      if (query.data.from) conditions.push(`${table}.created_at >= $${add(query.data.from.toISOString())}`);
      if (query.data.to) conditions.push(`${table}.created_at <= $${add(query.data.to.toISOString())}`);
      return { where: conditions.join(" AND "), params };
    };
    const taskScope = scope("tasks");
    const actionScope = scope("actions");

    const [moments, tasks, actions, projects] = await Promise.all([
      db.query(
        `SELECT ${momentColumns} FROM context_moments
         WHERE ${momentConditions.join(" AND ")} ORDER BY captured_at ASC`,
        momentParams,
      ),
      db.query(
        `SELECT id, project_id, moment_id, title, notes, priority, status, created_at, completed_at
         FROM tasks WHERE ${taskScope.where} ORDER BY created_at ASC`,
        taskScope.params,
      ),
      db.query(
        `SELECT id, moment_id, project_id, action_type, risk_tier, status, payload, result, created_at
         FROM actions WHERE ${actionScope.where} ORDER BY created_at ASC`,
        actionScope.params,
      ),
      db.query(
        `SELECT id, name, description, created_at FROM projects
         WHERE user_id = $1 AND archived = false AND ($2::uuid IS NULL OR id = $2)
         ORDER BY created_at ASC`,
        [userId, query.data.project_id ?? null],
      ),
    ]);
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail) VALUES ($1, 'export', $2)`,
      [
        userId,
        JSON.stringify({
          moments: moments.rowCount,
          tasks: tasks.rowCount,
          actions: actions.rowCount,
          filtered: Boolean(query.data.project_id || query.data.from || query.data.to),
        }),
      ],
    );
    analytics.track(userId, "export_requested", {
      moments: moments.rowCount ?? 0,
      filtered: Boolean(query.data.project_id || query.data.from || query.data.to),
    });
    reply.header(
      "content-disposition",
      `attachment; filename="nova-context-export-${new Date().toISOString().slice(0, 10)}.json"`,
    );
    // M8: media rides along as redacted data URLs + metadata — the user's
    // data leaves whole, and ONLY the redacted form exists to export.
    const momentIds = moments.rows.map((r: { id: string }) => r.id);
    const mediaMap = media
      ? await media.exportForMoments(userId, momentIds)
      : new Map<string, never[]>();
    return {
      exported_at: new Date().toISOString(),
      format_version: 2,
      filters: {
        project_id: query.data.project_id ?? null,
        from: query.data.from?.toISOString() ?? null,
        to: query.data.to?.toISOString() ?? null,
      },
      projects: projects.rows,
      moments: moments.rows.map((row) => ({
        ...rowToMoment(row),
        media: mediaMap.get((row as { id: string }).id) ?? [],
      })),
      tasks: tasks.rows,
      actions: actions.rows,
    };
  });

  /**
   * Delete (M3): removes the moment AND everything derived from it — tasks,
   * actions, embeddings, entity mentions (FK cascade), entities left without
   * mentions, memory items (FK cascade). The audit records THAT a deletion
   * happened (host + counts), never the deleted content.
   */
  app.delete("/v1/context/moments/:id", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const userId = requireAuth(req).userId;

    const existing = await db.query<{ id: string; source_meta: Record<string, unknown> }>(
      `SELECT id, source_meta FROM context_moments WHERE id = $1 AND user_id = $2`,
      [params.data.id, userId],
    );
    const moment = existing.rows[0];
    if (!moment) return reply.code(404).send({ error: "not_found" });

    const client = await db.connect();
    let deletedTasks = 0;
    let deletedActions = 0;
    let mediaResult = { deleted: 0, queued: 0 };
    try {
      await client.query("BEGIN");
      // Blocks concurrent inserts that reference the moment, so no derived row
      // can slip in between the deletes below and end up detached by SET NULL.
      await client.query("SELECT 1 FROM context_moments WHERE id = $1 FOR UPDATE", [moment.id]);
      // M8: blobs before the rows cascade away (objects don't), and after the
      // lock, so an image being registered right now is not missed.
      // M9: blob failures tombstone into media_delete_queue instead of
      // failing the user's delete or silently leaking the object.
      if (media) mediaResult = await media.deleteForMoments(userId, [moment.id], client);
      deletedTasks =
        (await client.query("DELETE FROM tasks WHERE moment_id = $1 AND user_id = $2", [
          moment.id,
          userId,
        ])).rowCount ?? 0;
      deletedActions =
        (await client.query("DELETE FROM actions WHERE moment_id = $1 AND user_id = $2", [
          moment.id,
          userId,
        ])).rowCount ?? 0;
      await client.query(
        "DELETE FROM embeddings WHERE owner_kind = 'moment' AND owner_id = $1",
        [moment.id],
      );
      // moment_media, entity_mentions, memory_items cascade via FK.
      await client.query("DELETE FROM context_moments WHERE id = $1", [moment.id]);
      const deletedEntities = await deleteOrphanEntities(client, userId);
      await client.query(
        `INSERT INTO audit_log (user_id, event_type, subject_kind, subject_id, detail)
         VALUES ($1, 'moment.delete', 'moment', $2, $3)`,
        [
          userId,
          moment.id,
          JSON.stringify({
            url_host: safeHost(moment.source_meta),
            deleted_tasks: deletedTasks,
            deleted_actions: deletedActions,
            deleted_entities: deletedEntities,
            deleted_media_objects: mediaResult.deleted,
            queued_media_deletions: mediaResult.queued,
          }),
        ],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    analytics.track(userId, "delete_requested", { kind: "moment" });
    return {
      deleted: true,
      tasks: deletedTasks,
      actions: deletedActions,
      media: mediaResult.deleted,
      media_queued: mediaResult.queued,
    };
  });
}

function safeHost(sourceMeta: Record<string, unknown>): string | null {
  const url = sourceMeta["url"];
  if (typeof url !== "string") return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
