import {
  NEEDS_PROJECT_LIMIT,
  OPEN_TASKS_LIMIT,
  RESURFACE_LIMIT,
  WEEKLY_REVIEW_DAYS,
  reviewMomentTitle,
  weeklyReviewWindows,
  type ReviewMoment,
  type WeeklyReviewResponse,
} from "@nova/schema";
import type pg from "pg";
import { INBOX_PROJECT_NAME, RETRIEVAL_TOP_K } from "../ops/alpha-bar.js";

/**
 * Revisión semanal (ROADMAP Horizonte 2): consultas de solo lectura, siempre
 * acotadas al usuario. `now` se inyecta para que los tests fijen la ventana.
 *
 * Definiciones compartidas con el alpha bar (`ops/alpha-bar.ts`), para que lo
 * que el usuario ve y lo que mide el operador no diverjan:
 *   - "vinculada" = proyecto distinto de Inbox;
 *   - "recuperada" = alguna búsqueda con texto la devolvió en el top
 *     `RETRIEVAL_TOP_K`. Una captura "olvidada" es la que no cumple eso.
 */

interface MomentRow {
  id: string;
  captured_at: Date;
  source_mode: ReviewMoment["source_mode"];
  source_meta: Record<string, unknown> | null;
  intent_text: string | null;
  summary: string | null;
  project_id: string | null;
  project_name: string | null;
}

const MOMENT_SELECT = `
  m.id, m.captured_at, m.source_mode, m.source_meta, m.intent_text, m.summary,
  m.project_id, p.name AS project_name`;

/** Sin proyecto o en Inbox. `$2` es el nombre de Inbox. */
const NEEDS_PROJECT = `(m.project_id IS NULL OR p.name = $2)`;

/** Ninguna búsqueda con texto la devolvió en el top-k. `$k` es el tope. */
const forgotten = (k: string) =>
  `NOT EXISTS (SELECT 1 FROM moment_retrievals r
               WHERE r.moment_id = m.id AND r.best_rank <= ${k})`;

function toReviewMoment(row: MomentRow): ReviewMoment {
  const url = typeof row.source_meta?.["url"] === "string" ? row.source_meta["url"] : null;
  return {
    id: row.id,
    captured_at: row.captured_at.toISOString(),
    source_mode: row.source_mode,
    title: reviewMomentTitle(row.source_meta),
    url,
    intent_text: row.intent_text,
    summary: row.summary,
    project_id: row.project_id,
    project_name: row.project_name,
  };
}

export async function loadWeeklyReview(
  db: pg.Pool | pg.PoolClient,
  userId: string,
  now: Date = new Date(),
  opts: { retrievalTracking?: boolean } = {},
): Promise<WeeklyReviewResponse> {
  // Sin registro de recuperaciones (NOVA_ANALYTICS=off) toda captura parecería
  // "nunca encontrada": no se calcula `resurface` en vez de mostrar algo falso.
  const resurfaceAvailable = opts.retrievalTracking ?? true;
  const { weekStart, weekEnd, resurfaceStart } = weeklyReviewWindows(now);
  // $1 usuario · $2 Inbox · $3 inicio semana · $4 fin (now)
  const base = [userId, INBOX_PROJECT_NAME, weekStart, weekEnd];

  const [stats, byProject, needsProject, resurface, openTasks] = await Promise.all([
    db.query<{
      captures: number;
      linked: number;
      needs_project: number;
      tasks_completed: number;
      open_tasks: number;
      pending_approvals: number;
      forgotten: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM context_moments m
            LEFT JOIN projects p ON p.id = m.project_id
           WHERE m.user_id = $1 AND m.captured_at >= $3 AND m.captured_at <= $4) AS captures,
         (SELECT count(*)::int FROM context_moments m
            LEFT JOIN projects p ON p.id = m.project_id
           WHERE m.user_id = $1 AND m.captured_at >= $3 AND m.captured_at <= $4
             AND NOT ${NEEDS_PROJECT}) AS linked,
         (SELECT count(*)::int FROM context_moments m
            LEFT JOIN projects p ON p.id = m.project_id
           WHERE m.user_id = $1 AND m.captured_at >= $3 AND m.captured_at <= $4
             AND ${NEEDS_PROJECT}) AS needs_project,
         (SELECT count(*)::int FROM tasks t
           WHERE t.user_id = $1 AND t.status = 'done'
             AND t.completed_at >= $3 AND t.completed_at <= $4) AS tasks_completed,
         (SELECT count(*)::int FROM tasks t
           WHERE t.user_id = $1 AND t.status = 'open' AND t.created_at <= $4) AS open_tasks,
         (SELECT count(*)::int FROM actions a
           WHERE a.user_id = $1 AND a.status = 'proposed' AND a.created_at <= $4) AS pending_approvals,
         CASE WHEN $7::boolean THEN
           (SELECT count(*)::int FROM context_moments m
             WHERE m.user_id = $1 AND m.captured_at >= $5 AND m.captured_at < $3
               AND ${forgotten("$6")})
         ELSE 0 END AS forgotten`,
      [...base, resurfaceStart, RETRIEVAL_TOP_K, resurfaceAvailable],
    ),
    db.query<{ project_id: string; name: string; is_inbox: boolean; captures: number }>(
      `SELECT p.id AS project_id, p.name, (p.name = $2) AS is_inbox, count(*)::int AS captures
       FROM context_moments m JOIN projects p ON p.id = m.project_id
       WHERE m.user_id = $1 AND m.captured_at >= $3 AND m.captured_at <= $4
       GROUP BY p.id, p.name
       ORDER BY captures DESC, p.name ASC`,
      base,
    ),
    db.query<MomentRow>(
      `SELECT ${MOMENT_SELECT}
       FROM context_moments m LEFT JOIN projects p ON p.id = m.project_id
       WHERE m.user_id = $1 AND m.captured_at >= $3 AND m.captured_at <= $4
         AND ${NEEDS_PROJECT}
       ORDER BY m.captured_at DESC, m.id
       LIMIT $5`,
      [...base, NEEDS_PROJECT_LIMIT],
    ),
    // Olvidadas, las más recientes primero. Deliberadamente NO se prioriza
    // tener intención hablada: la revisión empujaría hacia la recuperación justo
    // al grupo "con intención" y sesgaría la prueba de falsación (THEORY §6),
    // que compara la recuperación de capturas con y sin intención.
    resurfaceAvailable
      ? db.query<MomentRow>(
          `SELECT ${MOMENT_SELECT}
           FROM context_moments m LEFT JOIN projects p ON p.id = m.project_id
           WHERE m.user_id = $1 AND m.captured_at >= $2 AND m.captured_at < $3
             AND ${forgotten("$4")}
           ORDER BY m.captured_at DESC, m.id
           LIMIT $5`,
          [userId, resurfaceStart, weekStart, RETRIEVAL_TOP_K, RESURFACE_LIMIT],
        )
      : Promise.resolve({ rows: [] as MomentRow[] }),
    db.query<{
      id: string;
      title: string;
      priority: "low" | "normal" | "high";
      created_at: Date;
      project_name: string | null;
      moment_id: string | null;
    }>(
      `SELECT t.id, t.title, t.priority, t.created_at, p.name AS project_name, t.moment_id
       FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
       WHERE t.user_id = $1 AND t.status = 'open' AND t.created_at <= $2
       ORDER BY t.created_at ASC, t.id
       LIMIT $3`,
      [userId, weekEnd, OPEN_TASKS_LIMIT],
    ),
  ]);

  const s = stats.rows[0]!;
  return {
    window: {
      start: weekStart.toISOString(),
      end: weekEnd.toISOString(),
      days: WEEKLY_REVIEW_DAYS,
    },
    stats: {
      captures: s.captures,
      linked_captures: s.linked,
      needs_project: s.needs_project,
      tasks_completed: s.tasks_completed,
      open_tasks: s.open_tasks,
      pending_approvals: s.pending_approvals,
      forgotten_captures: s.forgotten,
    },
    by_project: byProject.rows,
    needs_project: needsProject.rows.map(toReviewMoment),
    resurface_available: resurfaceAvailable,
    resurface: resurface.rows.map(toReviewMoment),
    open_tasks: openTasks.rows.map((t) => ({
      id: t.id,
      title: t.title,
      priority: t.priority,
      created_at: t.created_at.toISOString(),
      project_name: t.project_name,
      moment_id: t.moment_id,
    })),
  };
}
