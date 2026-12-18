import { z } from "zod";
import { sourceModeSchema } from "./context-moment.js";

/**
 * Revisión semanal (ROADMAP Horizonte 2, riesgo "Alpha users capture but never
 * revisit — memory without retrieval is a novelty toy. Mitigate: weekly-review
 * surface"). `GET /v1/review/weekly` devuelve, para el usuario autenticado:
 *
 *   - la semana: capturas de los últimos 7 días, cuántas están vinculadas a un
 *     proyecto real (no Inbox) y el reparto por proyecto;
 *   - `needs_project`: capturas de la semana sin proyecto o en Inbox, para
 *     clasificarlas desde la propia revisión;
 *   - `resurface`: capturas de las 4 semanas anteriores que ninguna búsqueda con
 *     texto ha devuelto nunca (`moment_retrievals`), las más recientes primero;
 *   - `open_tasks`: tareas abiertas, las más antiguas primero;
 *   - `pending_approvals`: acciones propuestas que esperan confirmación.
 *
 * La ventana es móvil (últimos 7 días desde ahora), no la semana de calendario:
 * el servidor no conoce la zona horaria del usuario.
 */

export const WEEKLY_REVIEW_DAYS = 7;
/** Hasta cuántas semanas atrás se buscan capturas olvidadas, tras la semana actual. */
export const RESURFACE_WEEKS = 4;
export const NEEDS_PROJECT_LIMIT = 20;
export const RESURFACE_LIMIT = 5;
export const OPEN_TASKS_LIMIT = 10;

const iso = z.string().datetime({ offset: true });

export const reviewMomentSchema = z.object({
  id: z.string().uuid(),
  captured_at: iso,
  source_mode: sourceModeSchema,
  title: z.string(),
  url: z.string().nullable(),
  intent_text: z.string().nullable(),
  summary: z.string().nullable(),
  project_id: z.string().uuid().nullable(),
  project_name: z.string().nullable(),
});
export type ReviewMoment = z.infer<typeof reviewMomentSchema>;

export const reviewProjectCountSchema = z.object({
  project_id: z.string().uuid(),
  name: z.string(),
  is_inbox: z.boolean(),
  captures: z.number().int().nonnegative(),
});

export const reviewTaskSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  priority: z.enum(["low", "normal", "high"]),
  created_at: iso,
  project_name: z.string().nullable(),
  moment_id: z.string().uuid().nullable(),
});

export const weeklyReviewResponseSchema = z.object({
  window: z.object({
    start: iso,
    end: iso,
    days: z.literal(WEEKLY_REVIEW_DAYS),
  }),
  stats: z.object({
    captures: z.number().int().nonnegative(),
    /** Con proyecto distinto de Inbox (misma definición que el alpha bar). */
    linked_captures: z.number().int().nonnegative(),
    /** Sin proyecto o en Inbox: el total de `needs_project`, no solo los mostrados. */
    needs_project: z.number().int().nonnegative(),
    tasks_completed: z.number().int().nonnegative(),
    open_tasks: z.number().int().nonnegative(),
    pending_approvals: z.number().int().nonnegative(),
    /** Total de capturas olvidadas en la ventana de `resurface`, no solo las mostradas. */
    forgotten_captures: z.number().int().nonnegative(),
  }),
  by_project: z.array(reviewProjectCountSchema),
  needs_project: z.array(reviewMomentSchema),
  /**
   * false cuando las recuperaciones no se registran (`NOVA_ANALYTICS=off`):
   * sin `moment_retrievals` no se puede saber qué capturas "nunca se
   * encontraron", así que `resurface` va vacío y `forgotten_captures` a 0 en
   * lugar de afirmar que todo está olvidado.
   */
  resurface_available: z.boolean(),
  resurface: z.array(reviewMomentSchema),
  open_tasks: z.array(reviewTaskSchema),
});
export type WeeklyReviewResponse = z.infer<typeof weeklyReviewResponseSchema>;

/**
 * Título visible de una captura: el de la página; si no hay, el host de la URL;
 * si tampoco, un genérico. Nunca usa el texto extraído (podría ser largo o sensible).
 */
export function reviewMomentTitle(sourceMeta: Record<string, unknown> | null | undefined): string {
  const title = typeof sourceMeta?.["title"] === "string" ? sourceMeta["title"].trim() : "";
  if (title) return title.slice(0, 200);
  const url = typeof sourceMeta?.["url"] === "string" ? sourceMeta["url"] : "";
  // Sin `URL`: este paquete no carga tipos de DOM ni de Node. Esquema://[usuario@]host
  const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:@\s]+)/i.exec(url)?.[1];
  if (host) return host.toLowerCase();
  return "Untitled capture";
}

/**
 * Ventanas de la revisión para una hora de referencia:
 *   semana        [now - 7d, now]
 *   olvidadas     [now - 7d - 4 semanas, now - 7d)
 */
export function weeklyReviewWindows(now: Date): {
  weekStart: Date;
  weekEnd: Date;
  resurfaceStart: Date;
} {
  const day = 24 * 60 * 60 * 1000;
  const weekStart = new Date(now.getTime() - WEEKLY_REVIEW_DAYS * day);
  const resurfaceStart = new Date(weekStart.getTime() - RESURFACE_WEEKS * 7 * day);
  return { weekStart, weekEnd: new Date(now.getTime()), resurfaceStart };
}
