import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, pendingMigrations } from "../../src/db/migrate.js";

/**
 * 0022 (moment_opens) on a scratch database, through the REAL runner and the
 * rollback applied exactly as its header says (psql --single-transaction):
 *
 *   every migration but 0022 → snapshot + data in context_moments
 *   → 0022 behind a long write transaction times out and leaves nothing
 *   → 0022 applies without rewriting existing tables
 *   → rollback restores the snapshot, keeps the data, un-registers 0022
 *   → the runner re-applies 0022 (and never runs the rollback itself).
 *
 * 0022 goes last to mirror production, where 0021 (open PR #56) may land
 * after it: the runner skips by name, not order.
 */
const databaseUrl = process.env.DATABASE_URL;
const MIGRATIONS = new URL("../../migrations/", import.meta.url);
const M22 = "0022_moment_opens.sql";
const DOWN = fileURLToPath(new URL("rollback/0022_moment_opens.down.sql", MIGRATIONS));
const scratch = `nova_m22_opens_${process.pid}_${Date.now()}`;

describe.skipIf(!databaseUrl)("migration 0022 moment_opens: apply, roll back, re-apply", () => {
  let admin: pg.Client;
  let db: pg.Client;
  let scratchUrl: string;
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();

  const apply = async (f: string) => {
    await db.query("BEGIN");
    await db.query(readFileSync(new URL(f, MIGRATIONS), "utf8"));
    await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
    await db.query("COMMIT");
  };
  // Internal (FK) triggers are counted, not named: their names carry OIDs.
  const schema = async () =>
    (
      await db.query(
        `SELECT 'col' AS k, table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '') AS v
           FROM information_schema.columns WHERE table_schema = 'public'
         UNION ALL SELECT 'idx', indexdef FROM pg_indexes WHERE schemaname = 'public'
         UNION ALL SELECT 'con', conrelid::regclass || ':' || pg_get_constraintdef(oid) FROM pg_constraint
           WHERE connamespace = 'public'::regnamespace
         UNION ALL SELECT 'rel', relname || ':' || relkind::text || ':' || coalesce(relacl::text, '') FROM pg_class
           WHERE relnamespace = 'public'::regnamespace
         UNION ALL SELECT 'trg', tgrelid::regclass || ':' || count(*) FROM pg_trigger
           WHERE tgrelid IN ('context_moments'::regclass, 'users'::regclass) GROUP BY tgrelid
         UNION ALL SELECT 'mig', name FROM schema_migrations
         ORDER BY 1, 2`,
      )
    ).rows.map((r) => `${r.k} ${r.v}`);
  const filenodes = async () =>
    (
      await db.query(
        `SELECT pg_relation_filenode('context_moments') AS moments, pg_relation_filenode('users') AS users`,
      )
    ).rows[0];
  const hasTable = async () =>
    (await db.query(`SELECT to_regclass('moment_opens') IS NOT NULL AS t`)).rows[0].t as boolean;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${scratch}`);
    const u = new URL(databaseUrl!);
    u.pathname = `/${scratch}`;
    scratchUrl = u.toString();
    db = new pg.Client({ connectionString: scratchUrl });
    await db.connect();
    await db.query(
      `CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
  });
  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await admin?.end();
  });

  it("applies without rewriting, rolls back to the exact prior schema, and re-applies", async () => {
    expect(files).toContain(M22);
    for (const f of files.filter((f) => f !== M22)) await apply(f);
    const before = await schema();

    const userId = (
      await db.query(`INSERT INTO users (email) VALUES ('opens-mig@nova.local') RETURNING id`)
    ).rows[0].id as string;
    await db.query(
      `INSERT INTO context_moments (user_id, source_mode)
       SELECT $1, 'instant_capture' FROM generate_series(1, 2000)`,
      [userId],
    );
    const nodes = await filenodes();

    // 1) Behind a long write transaction on users, 0022 gives up after its
    //    lock_timeout instead of queueing every capture write behind it, and
    //    leaves nothing behind.
    const holder = new pg.Client({ connectionString: scratchUrl });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`UPDATE users SET display_name = display_name WHERE id = $1`, [userId]);
      const t0 = Date.now();
      await expect(migrate(scratchUrl)).rejects.toThrow(/0022_moment_opens\.sql failed: .*lock timeout/);
      expect(Date.now() - t0).toBeLessThan(15_000);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    expect(await hasTable()).toBe(false);
    expect(await schema()).toEqual(before);

    // 2) The real runner applies exactly 0022, with no table rewrite.
    expect(await migrate(scratchUrl)).toEqual([M22]);
    expect(await hasTable()).toBe(true);
    expect(await filenodes()).toEqual(nodes);
    expect((await db.query(`SELECT count(*)::int AS n FROM context_moments`)).rows[0].n).toBe(2000);
    // Idempotent if its SQL is ever run again by hand.
    await db.query("BEGIN");
    await db.query(readFileSync(new URL(M22, MIGRATIONS), "utf8"));
    await db.query("COMMIT");
    await db.query(
      `INSERT INTO moment_opens (moment_id, user_id, search_opened_at)
       SELECT id, user_id, now() FROM context_moments LIMIT 3`,
    );

    // 3) The rollback, exactly as its header says.
    execFileSync("psql", [scratchUrl, "-v", "ON_ERROR_STOP=1", "--single-transaction", "-q", "-f", DOWN], {
      stdio: "pipe",
    });
    expect(await schema()).toEqual(before);
    expect(await filenodes()).toEqual(nodes);
    expect((await db.query(`SELECT count(*)::int AS n FROM context_moments`)).rows[0].n).toBe(2000);
    expect((await db.query(`SELECT 1 FROM schema_migrations WHERE name = $1`, [M22])).rowCount).toBe(0);

    // 4) The runner re-applies 0022 only: it never reads rollback/.
    expect(await pendingMigrations(db)).toEqual([M22]);
    expect(await migrate(scratchUrl)).toEqual([M22]);
    expect(await pendingMigrations(db)).toEqual([]);
    const [m1, m2] = (await db.query(`SELECT id FROM context_moments LIMIT 2`)).rows.map(
      (r) => r.id as string,
    );
    await db.query(
      `INSERT INTO moment_opens (moment_id, user_id) VALUES ($1, $3), ($2, $3)`,
      [m1, m2, userId],
    );
    // Cascades with the moment, then with the account.
    await db.query(`DELETE FROM context_moments WHERE id = $1`, [m1]);
    expect((await db.query(`SELECT moment_id FROM moment_opens`)).rows).toEqual([{ moment_id: m2 }]);
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
    expect((await db.query(`SELECT 1 FROM moment_opens`)).rowCount).toBe(0);
  }, 60_000);

  it("its rollback header names every API file that reads or writes moment_opens", () => {
    // Step 1 of the rollback is "deploy an API that never touches the table":
    // a reader missing from that list (the account export once was) answers
    // 500 after the rollback.
    const src = fileURLToPath(new URL("../../src/", import.meta.url));
    const users = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .filter((f) => readFileSync(join(src, f), "utf8").includes("moment_opens"))
      .map((f) => `services/api/src/${f.split(sep).join("/")}`)
      .sort();
    expect(users.length).toBeGreaterThan(0);
    const header = readFileSync(DOWN, "utf8");
    for (const f of users) expect(header).toContain(f);
  });
});
