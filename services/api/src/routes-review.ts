import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Analytics } from "./analytics.js";
import { requireAuth } from "./auth/plugin.js";
import { loadWeeklyReview } from "./review/weekly.js";

/**
 * GET /v1/review/weekly — revisión semanal del usuario autenticado
 * (ROADMAP Horizonte 2: "weekly-review surface"). Solo lectura.
 *
 * Registra `weekly_review_opened` con recuentos (nunca contenido ni ids) para
 * que el operador pueda ver si los usuarios vuelven a revisar lo capturado:
 * el riesgo que esta superficie mitiga es justo que no lo hagan.
 */
export function registerReviewRoutes(
  app: FastifyInstance,
  deps: { db: pg.Pool; analytics: Analytics },
): void {
  const { db, analytics } = deps;

  app.get("/v1/review/weekly", async (req) => {
    const userId = requireAuth(req).userId;
    const review = await loadWeeklyReview(db, userId, new Date(), {
      retrievalTracking: analytics.enabled,
    });
    analytics.track(userId, "weekly_review_opened", {
      captures: review.stats.captures,
      needs_project: review.stats.needs_project,
      forgotten_captures: review.stats.forgotten_captures,
      open_tasks: review.stats.open_tasks,
    });
    return review;
  });
}
