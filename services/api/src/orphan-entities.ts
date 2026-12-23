import type pg from "pg";

/**
 * Entities hold names pulled from captured text and are shared across moments:
 * the FK cascade removes only the mentions. Call inside the deleting
 * transaction, after the moments are gone.
 */
export async function deleteOrphanEntities(
  client: pg.PoolClient,
  userId: string,
): Promise<number> {
  // Two concurrent deletions of moments sharing an entity would each still see
  // the other's mention and both keep it.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`entity-sweep:${userId}`]);
  const orphan = "NOT EXISTS (SELECT 1 FROM entity_mentions m WHERE m.entity_id = e.id)";
  // Lock first and re-check in a second statement: an enrichment may be
  // attaching a mention right now, and only a new snapshot sees it.
  const { rows } = await client.query<{ id: string }>(
    `SELECT e.id FROM entities e WHERE e.user_id = $1 AND ${orphan} FOR UPDATE`,
    [userId],
  );
  if (!rows.length) return 0;
  const deleted = await client.query(
    `DELETE FROM entities e WHERE e.id = ANY($1::uuid[]) AND ${orphan}`,
    [rows.map((r) => r.id)],
  );
  return deleted.rowCount ?? 0;
}
