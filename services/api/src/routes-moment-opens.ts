import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { MOMENT_OPEN_SOURCES, type Analytics } from "./analytics.js";
import { requireAuth } from "./auth/plugin.js";

/**
 * POST /v1/context/moments/:id/opens — the web detail view (/moments/[id])
 * reports that the user opened this moment, and from where. It feeds the
 * theory's falsification test (THEORY §6): 0020 knows a search RETURNED a
 * moment; this knows the user then OPENED it.
 *
 * Contract:
 *   - 204 once recorded, and also when analytics is off or the write fails
 *     (instrumentation never breaks the page that calls it);
 *   - 404 for an id that is not one of the caller's moments, with analytics
 *     on or off, so the off-switch does not change what the endpoint reveals;
 *   - 400 for an unknown `source`. Nothing but ids and timestamps is stored.
 */
const paramsSchema = z.object({ id: z.string().uuid() });
const bodySchema = z.object({ source: z.enum(MOMENT_OPEN_SOURCES) }).strict();

export function registerMomentOpenRoutes(
  app: FastifyInstance,
  deps: { db: pg.Pool; analytics: Analytics },
): void {
  const { db, analytics } = deps;

  app.post("/v1/context/moments/:id/opens", async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const userId = requireAuth(req).userId;
    const body = bodySchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });

    const owned = await db.query(
      `SELECT 1 FROM context_moments WHERE id = $1 AND user_id = $2`,
      [params.data.id, userId],
    );
    if (owned.rowCount === 0) return reply.code(404).send({ error: "not_found" });

    await analytics.trackOpen(userId, params.data.id, body.data.source);
    return reply.code(204).send();
  });
}
