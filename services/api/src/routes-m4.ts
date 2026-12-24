import type { FastifyInstance } from "fastify";
import { requireAuth } from "./auth/plugin.js";
import type pg from "pg";
import { z } from "zod";
import { instantParamSchema } from "@nova/schema";
import { Analytics, productEventRequestSchema } from "./analytics.js";
import type { MediaService } from "./media/media-service.js";
import { deleteOrphanEntities } from "./orphan-entities.js";

export interface M4RouteDeps {
  db: pg.Pool;
  analytics: Analytics;
  /** M8: media pipeline (null = unavailable). */
  media: MediaService | null;
}

/** Friendly explanations for the audit page. Anything not listed renders
 * with its raw event type. */
export const AUDIT_EVENT_LABELS: Record<string, string> = {
  capture: "Context Moment captured",
  transcription: "Voice clip transcribed (audio not stored)",
  "project.link.override": "Project suggestion overridden by you",
  "action.propose": "Action proposed",
  "action.approve": "Action approved by you",
  "action.reject": "Action rejected by you",
  "action.execute": "Action executed",
  "action.execute.failed": "Action execution failed",
  "enrichment.completed": "Enrichment completed",
  "enrichment.failed": "Enrichment failed",
  "live.qa": "Live question answered (content not retained)",
  "live.session.start": "Live session started",
  "live.session.stop": "Live session ended (buffer destroyed)",
  "moment.delete": "Context Moment deleted (content removed)",
  "project.create": "Project created",
  "project.delete": "Project deleted",
  "moment.update": "Context Moment updated (project link / intent)",
  export: "Data export downloaded",
  "auth.signup": "Account created",
  "auth.login": "Signed in",
  "auth.logout": "Signed out",
  "auth.session.revoke": "Session revoked by you",
  "auth.extension.paired": "Browser extension connected",
  "action.queued": "Action queued for execution",
  "action.executing": "Action execution started",
  "notion.connect.start": "Notion connection started",
  "notion.connect.completed": "Notion connected",
  "notion.connect.failed": "Notion connection failed",
  "notion.disconnect": "Notion disconnected",
  "notion.destination.set": "Notion destination changed",
  "auth.password.change": "Password changed (other sessions signed out)",
  "auth.password.reset": "Password reset by operator (all sessions signed out)",
  "auth.sessions.revoke_all": "All other sessions signed out",
  "media.backfill": "Legacy screenshot moved into encrypted media storage",
  "media.cleanup": "Orphaned media object(s) removed from storage",
  "media.view": "Stored media viewed",
  "media.adapter_access": "Stored media read for an external integration",
  "enrichment.version.selected": "Enrichment version selected as current",
};

export function registerM4Routes(app: FastifyInstance, deps: M4RouteDeps): void {
  const { db, analytics, media } = deps;

  /**
   * User-visible audit log (M4). detail is payload-free by contract
   * (SECURITY_PRIVACY_GOVERNANCE) — every writer stores metadata/counts only,
   * and the security suite asserts captured secrets never appear here.
   */
  app.get("/v1/audit", async (req, reply) => {
    const query = z
      .object({
        event_type: z.string().max(64).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: instantParamSchema.optional(),
      })
      .safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "invalid_request" });
    const userId = requireAuth(req).userId;

    const conditions = ["user_id = $1"];
    const params: unknown[] = [userId];
    if (query.data.event_type) {
      params.push(query.data.event_type);
      conditions.push(`event_type = $${params.length}`);
    }
    if (query.data.before) {
      params.push(query.data.before);
      conditions.push(`created_at < $${params.length}`);
    }
    params.push(query.data.limit);
    const { rows } = await db.query(
      `SELECT id, event_type, subject_kind, subject_id, detail, created_at
       FROM audit_log
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return {
      items: rows.map((r) => ({
        ...r,
        created_at: r.created_at.toISOString(),
        label: AUDIT_EVENT_LABELS[r.event_type] ?? r.event_type,
      })),
    };
  });

  /**
   * Client-side product events (extension/web). Allowlisted names, short
   * props only — captured content structurally cannot fit. Live-session
   * lifecycle events also land in the user-visible audit log.
   */
  app.post("/v1/events", async (req, reply) => {
    const parsed = productEventRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_event" });
    }
    const userId = requireAuth(req).userId;
    analytics.track(userId, parsed.data.event, parsed.data.props);

    if (
      parsed.data.event === "live_session_started" ||
      parsed.data.event === "live_session_stopped"
    ) {
      await db.query(
        `INSERT INTO audit_log (user_id, event_type, detail) VALUES ($1, $2, $3)`,
        [
          userId,
          parsed.data.event === "live_session_started"
            ? "live.session.start"
            : "live.session.stop",
          JSON.stringify(parsed.data.props),
        ],
      );
    }
    return reply.code(202).send({ accepted: true });
  });

  /**
   * Project deletion (M4). Removes the project and (by explicit flag)
   * everything inside it. The web UI confirms before calling; the audit
   * records counts, never content.
   */
  app.delete("/v1/projects/:id", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
    const query = z
      .object({ delete_moments: z.enum(["true", "false"]).default("false") })
      .safeParse(req.query);
    if (!params.success || !query.success) {
      return reply.code(404).send({ error: "not_found" });
    }
    const userId = requireAuth(req).userId;
    const project = (
      await db.query(
        `SELECT id, name FROM projects WHERE id = $1 AND user_id = $2 AND archived = false`,
        [params.data.id, userId],
      )
    ).rows[0];
    if (!project) return reply.code(404).send({ error: "not_found" });

    const deleteMoments = query.data.delete_moments === "true";
    const client = await db.connect();
    let momentCount = 0;
    let taskCount = 0;
    let actionCount = 0;
    let entityCount = 0;
    let mediaResult = { deleted: 0, queued: 0 };
    try {
      await client.query("BEGIN");
      if (deleteMoments) {
        const lockMoments = () =>
          client.query<{ id: string }>(
            "SELECT id FROM context_moments WHERE project_id = $1 AND user_id = $2 ORDER BY id FOR UPDATE",
            [project.id, userId],
          );
        // Moments first, like enrichment does when it inserts an action; the
        // opposite order deadlocks with it. Then the project row, which stops
        // new captures from entering (their FK needs it), and moments again
        // for the ones that entered in between.
        await lockMoments();
        await client.query("SELECT 1 FROM projects WHERE id = $1 FOR UPDATE", [project.id]);
        const momentIds = (await lockMoments()).rows.map((r) => r.id);
        momentCount = momentIds.length;
        if (momentIds.length && media) {
          // M8: object cleanup before the rows cascade away.
          // M9: failed blob deletes tombstone into media_delete_queue.
          mediaResult = await media.deleteForMoments(userId, momentIds, client);
        }
        if (momentIds.length) {
          await client.query(
            `DELETE FROM embeddings WHERE owner_kind = 'moment' AND owner_id = ANY($1::uuid[])`,
            [momentIds],
          );
        }
        taskCount =
          (await client.query(
            "DELETE FROM tasks WHERE user_id = $2 AND (project_id = $1 OR moment_id = ANY($3::uuid[]))",
            [project.id, userId, momentIds],
          )).rowCount ?? 0;
        actionCount =
          (await client.query(
            "DELETE FROM actions WHERE user_id = $2 AND (project_id = $1 OR moment_id = ANY($3::uuid[]))",
            [project.id, userId, momentIds],
          )).rowCount ?? 0;
        await client.query(
          "DELETE FROM context_moments WHERE project_id = $1 AND user_id = $2",
          [project.id, userId],
        );
        entityCount = await deleteOrphanEntities(client, userId);
      }
      // Remaining references (if not deleting content) null out via FKs.
      await client.query("DELETE FROM projects WHERE id = $1", [project.id]);
      await client.query(
        `INSERT INTO audit_log (user_id, event_type, subject_kind, subject_id, detail)
         VALUES ($1, 'project.delete', 'project', $2, $3)`,
        [
          userId,
          project.id,
          JSON.stringify({
            deleted_moments: momentCount,
            deleted_tasks: taskCount,
            deleted_actions: actionCount,
            deleted_entities: entityCount,
            deleted_media_objects: mediaResult.deleted,
            queued_media_deletions: mediaResult.queued,
            content_deleted: deleteMoments,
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
    analytics.track(userId, "delete_requested", {
      kind: "project",
      moments: momentCount,
    });
    return {
      deleted: true,
      moments: momentCount,
      tasks: taskCount,
      actions: actionCount,
    };
  });
}
