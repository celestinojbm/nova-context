import type pg from "pg";
import { redactText } from "@nova/context-engine";
import { EXTRACTOR_ID, extractFacts } from "./fact-extractor.js";

/**
 * PII filter for moments captured with redaction 'skipped' (review #25, pt 3):
 * the capture-time detectors (email, phone, card w/ Luhn, api_key, ssn, iban)
 * run before extraction. Detected values become [REDACTED:type] markers, so
 * the extractor drops those sentences entirely: no PII is copied to memory.
 */
export function filterSkippedPii(text: string | null): string | null {
  return text == null ? text : redactText(text).text;
}

/**
 * M20a: persist heuristic facts for one Context Moment into memory_items
 * (layer='semantic', author='model', status='active') + memory_item_sources.
 *
 * Privacy rules (docs/design/memoria-m20.md §1.4):
 *  - redaction_state must be 'applied' or 'skipped'; 'pending' (or anything
 *    unknown) is never read → returns { skipped: 'redaction_pending' }.
 *  - project local_only is inherited on every fact (memory_items.local_only)
 *    so later sync/export (M20b) can exclude them. Extraction itself is always
 *    local, so local_only content never leaves the box here.
 *  - Idempotent: unique (moment_id, content_hash).
 */

export interface WriteFactsResult {
  written: number;
  extracted: number;
  skipped?: "redaction_pending" | "not_found";
}

export async function writeMomentFacts(db: pg.Pool, momentId: string): Promise<WriteFactsResult> {
  let written = 0;
  // One transaction for the whole fact set: a memory_item never exists
  // without its memory_item_sources row (review #25, point 2).
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // The moment stays locked until its facts are written: linking it to a
    // local-only project meanwhile waits, and then finds them all.
    const { rows } = await client.query<{
      user_id: string;
      project_id: string | null;
      extracted_text: string | null;
      intent_text: string | null;
      redaction_state: string;
      captured_at: Date | null;
      local_only: boolean | null;
      source_mode: string | null;
    }>(
      `SELECT m.user_id, m.project_id, m.extracted_text, m.intent_text, m.redaction_state,
              m.captured_at, m.source_mode, p.local_only
       FROM context_moments m LEFT JOIN projects p ON p.id = m.project_id
       WHERE m.id = $1 FOR SHARE OF m`,
      [momentId],
    );
    const m = rows[0];
    const unreadable = !m
      ? "not_found"
      : m.redaction_state !== "applied" && m.redaction_state !== "skipped"
        ? "redaction_pending"
        : null;
    if (!m || unreadable) {
      await client.query("ROLLBACK");
      return { written: 0, extracted: 0, skipped: unreadable ?? "not_found" };
    }
    const skipped = m.redaction_state === "skipped";
    const facts = extractFacts(
      skipped ? filterSkippedPii(m.intent_text) : m.intent_text,
      skipped ? filterSkippedPii(m.extracted_text) : m.extracted_text,
    );
    const namespaceId = facts.length
      ? await resolveNamespace(client, m.user_id, m.project_id)
      : null;
    for (const f of facts) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO memory_items
           (user_id, moment_id, layer, content, metadata, status, valid_from, author, content_hash, extractor, local_only, namespace_id)
         VALUES ($1, $2, 'semantic', $3, $4, 'active', $5, 'model', $6, $7, $8, $9)
         ON CONFLICT (moment_id, content_hash) WHERE moment_id IS NOT NULL AND content_hash IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          m.user_id,
          momentId,
          f.content,
          JSON.stringify({
            kind: f.kind,
            // Provenance + trust (review #25, points 3/4): facts are DATA,
            // never instructions. LLM consumers must use renderFactsAsData().
            trust: "untrusted",
            redaction_state: m.redaction_state,
            source_mode: m.source_mode,
            instruction_like: f.instruction_like,
          }),
          m.captured_at,
          f.content_hash,
          EXTRACTOR_ID,
          Boolean(m.local_only),
          namespaceId,
        ],
      );
      const id = ins.rows[0]?.id;
      if (!id) continue;
      written++;
      await client.query(
        `INSERT INTO memory_item_sources (memory_item_id, moment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, momentId],
      );
    }
    await client.query("COMMIT");
    return { written, extracted: facts.length };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * M20c: namespace for new facts — the moment's project namespace, created on
 * demand like the API's ensureNamespaces, or 'default' when it has no project.
 * A project that cannot have one (archived, slug taken) leaves the fact
 * unassigned, invisible to every token, instead of leaking it into 'default'.
 */
export async function resolveNamespace(
  db: pg.Pool | pg.PoolClient,
  userId: string,
  projectId: string | null,
): Promise<string | null> {
  if (!projectId) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO memory_namespaces (user_id, slug, kind) VALUES ($1, 'default', 'default')
       ON CONFLICT (user_id, slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`,
      [userId],
    );
    return rows[0]!.id;
  }
  await db.query(
    `INSERT INTO memory_namespaces (user_id, slug, kind, project_id)
     SELECT user_id, 'proyecto/' || left(id::text, 8), 'project', id
     FROM projects WHERE id = $1 AND user_id = $2 AND archived = false
       AND NOT EXISTS (SELECT 1 FROM memory_namespaces WHERE project_id = $1 AND user_id = $2)
     ON CONFLICT DO NOTHING`,
    [projectId, userId],
  );
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM memory_namespaces
     WHERE project_id = $1 AND user_id = $2 AND archived_at IS NULL
     ORDER BY created_at LIMIT 1`,
    [projectId, userId],
  );
  return rows[0]?.id ?? null;
}
