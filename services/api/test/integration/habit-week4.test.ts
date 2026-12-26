import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { computeAlphaBar } from "../../src/ops/alpha-bar.js";
import { collectHabitWeek4Inputs, computeHabitWeek4 } from "../../src/ops/habit-week4.js";
import { runMaintenance } from "../../src/ops/maintenance.js";
import type { ObjectStore } from "../../src/media/object-store.js";
import { runAlphaReport } from "../../src/ops/report.js";

/**
 * Week-4 habit signal against real Postgres. Week 4 needs a past, so users,
 * captures and events are seeded with SQL at exact offsets (in hours) from
 * each user's signup. Every query is scoped to the users the test seeded.
 */
const databaseUrl = process.env.DATABASE_URL;

/** Week 4 is [504h, 672h) after signup. */
const WEEK4 = 504;
const DAY = 24;

describe.skipIf(!databaseUrl)("habit_week4 (ROADMAP week-4 habit signal)", () => {
  let db: pg.Pool;
  const userIds: string[] = [];
  const stamp = Date.now();
  const SECRET_TEXT = `habit week4 secret page text ${stamp}`;

  async function seedUser(signupHoursAgo = 30 * DAY, domain = "example.test"): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO users (email, created_at) VALUES ($1, now() - make_interval(hours => $2))
       RETURNING id`,
      [`habit-${stamp}-${userIds.length}@${domain}`, signupHoursAgo],
    );
    userIds.push(rows[0]!.id);
    return rows[0]!.id;
  }

  async function capture(userId: string, ...hoursAfterSignup: number[]): Promise<void> {
    for (const h of hoursAfterSignup) {
      await db.query(
        `INSERT INTO context_moments (user_id, source_mode, extracted_text, created_at)
         SELECT id, 'instant_capture', $2, created_at + make_interval(secs => $3)
         FROM users WHERE id = $1`,
        [userId, SECRET_TEXT, h * 3600],
      );
    }
  }

  async function event(userId: string, name: string, ...hoursAfterSignup: number[]): Promise<void> {
    for (const h of hoursAfterSignup) {
      await db.query(
        `INSERT INTO product_events (user_id, event, created_at)
         SELECT id, $2, created_at + make_interval(secs => $3) FROM users WHERE id = $1`,
        [userId, name, h * 3600],
      );
    }
  }

  beforeAll(async () => {
    await migrate(databaseUrl!);
    db = new pg.Pool({ connectionString: databaseUrl!, max: 3 });
  });

  afterAll(async () => {
    await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [userIds]);
    await db.end();
  });

  it("counts only week-4 captures: start inclusive, end exclusive", async () => {
    const user = await seedUser();
    await capture(user, 1, WEEK4 - 0.001); // week 1 and the last instant of week 3
    await capture(user, WEEK4, WEEK4 + 7 * DAY - 0.001);
    await capture(user, WEEK4 + 7 * DAY); // week 5

    expect(await collectHabitWeek4Inputs(db, { userIds: [user] })).toEqual({
      eligible_users: 1,
      capturing_users: 1,
      week4_captures: 2,
      capture_days: 2,
      return_users: 1,
      return_days: 2,
      median_return_days: 2,
    });
  });

  it("counts distinct 24h slots from captures and invocation events", async () => {
    const user = await seedUser();
    await capture(user, WEEK4 + 1, WEEK4 + 2); // slot 0, twice
    await event(user, "extension_opened", WEEK4 + 3); // slot 0 again
    await event(user, "instant_capture_started", WEEK4 + DAY + 1); // slot 1
    await event(user, "live_session_started", WEEK4 + 2 * DAY + 1); // slot 2
    // Not invocations, and not week 4.
    await event(user, "search_performed", WEEK4 + 3 * DAY + 1);
    await event(user, "action_approved", WEEK4 + 4 * DAY + 1);
    await event(user, "extension_opened", WEEK4 - 1, WEEK4 + 7 * DAY + 1);

    const inputs = await collectHabitWeek4Inputs(db, { userIds: [user] });
    expect(inputs).toMatchObject({ week4_captures: 2, capture_days: 1, return_days: 3 });
  });

  it("keeps users who stopped in the denominator, unlike the rolling-window average", async () => {
    const cohort: string[] = [];
    for (let i = 0; i < 5; i++) cohort.push(await seedUser());
    // One power user: 20 captures over 5 days of week 4. The other four left
    // after their first week.
    for (let d = 0; d < 5; d++) {
      for (let i = 0; i < 4; i++) await capture(cohort[0]!, WEEK4 + d * DAY + i + 1);
    }
    for (const id of cohort.slice(1)) await capture(id, 2, 3, 4);

    const rolling = await computeAlphaBar(db, { days: 14, userIds: cohort });
    expect(rolling.metrics.captures_per_user_per_week).toMatchObject({ value: 10, sample: 1 });

    const habit = await computeHabitWeek4(db, { userIds: cohort });
    expect(habit.verdict).toBe("not_met");
    expect(habit.metrics.captures_per_user).toMatchObject({ value: 4, sample: 5, status: "pass" });
    expect(habit.metrics.median_return_days).toMatchObject({ value: 0, status: "fail" });
    expect(habit.kill_signal).toBe(true);
    expect(habit.detail).toMatchObject({
      eligible_users: 5,
      capturing_users: 1,
      mean_return_days: 1,
    });
    const text = JSON.stringify(habit);
    expect(text).not.toContain(SECRET_TEXT);
    expect(text).not.toContain(cohort[0]!);
  });

  it("takes the cohort from users signed up at least 28 days before `now`", async () => {
    const old = await seedUser(28 * DAY + 1);
    const young = await seedUser(28 * DAY - 1);
    await capture(old, WEEK4 + 1);
    await capture(young, WEEK4 + 1);

    const nowInputs = await collectHabitWeek4Inputs(db, { userIds: [old, young] });
    expect(nowInputs).toMatchObject({ eligible_users: 1, week4_captures: 1 });
    // Two days earlier neither had completed week 4.
    const earlier = await collectHabitWeek4Inputs(db, {
      userIds: [old, young],
      now: new Date(Date.now() - 2 * DAY * 3600 * 1000),
    });
    expect(earlier).toMatchObject({ eligible_users: 0, median_return_days: null });
  });

  it("excludes synthetic accounts by default and deleted users always", async () => {
    const real = await seedUser();
    const smoke = await seedUser(30 * DAY, "alpha.local");
    const validate = await seedUser(30 * DAY, "nova-validate.invalid");
    const deleted = await seedUser();
    await db.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [deleted]);
    const ids = [real, smoke, validate, deleted];
    for (const id of ids) await capture(id, WEEK4 + 1);

    expect(await collectHabitWeek4Inputs(db, { userIds: ids })).toMatchObject({
      eligible_users: 1,
      week4_captures: 1,
    });
    expect(
      await collectHabitWeek4Inputs(db, { userIds: ids, includeSynthetic: true }),
    ).toMatchObject({ eligible_users: 3, week4_captures: 3 });
  });

  it("leaves users whose week-4 events were pruned out of the return metrics", async () => {
    // Ten years back and a nine-year horizon: the prune can only touch these users.
    const YEAR = 365 * DAY;
    const pruned: string[] = [];
    for (let i = 0; i < 5; i++) pruned.push(await seedUser(10 * YEAR));
    const recent = await seedUser();
    for (const id of [...pruned, recent]) {
      await capture(id, WEEK4 + 1);
      for (let d = 0; d < 5; d++) await event(id, "extension_opened", WEEK4 + d * DAY + 1);
    }
    const userIds = [...pruned, recent];

    const before = await computeHabitWeek4(db, { userIds });
    expect(before.metrics.median_return_days).toMatchObject({ value: 5, sample: 6, status: "pass" });

    const runIds: string[] = [];
    const maintain = async (apply: boolean) => {
      const { rows: known } = await db.query<{ id: string }>(`SELECT id FROM ops_maintenance_runs`);
      // Media cleanup is not under test: a store that fails only fails that section.
      await runMaintenance(db, {} as ObjectStore, { apply, pruneEventsDays: 9 * 365 });
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM ops_maintenance_runs WHERE id <> ALL($1::uuid[])`,
        [known.map((r) => r.id)],
      );
      runIds.push(...rows.map((r) => r.id));
    };
    try {
      await maintain(false); // a dry run deletes nothing, so it excludes nobody
      expect(await computeHabitWeek4(db, { userIds })).toEqual(before);

      await maintain(true);
      const after = await computeHabitWeek4(db, { userIds });
      // Their habit did not change, only the evidence: no fail, no kill signal.
      expect(after.kill_signal).toBeNull();
      expect(after.metrics.median_return_days).toMatchObject({
        value: 5,
        sample: 1,
        status: "insufficient_data",
      });
      expect(after.detail).toMatchObject({ return_users: 1, mean_return_days: 5 });
      // Captures are not pruned: that metric keeps the whole cohort.
      expect(after.metrics.captures_per_user).toEqual(before.metrics.captures_per_user);
      expect(after.detail.eligible_users).toBe(6);
    } finally {
      await db.query(`DELETE FROM ops_maintenance_runs WHERE id = ANY($1::uuid[])`, [runIds]);
    }
  });

  it("excludes by the latest effective cutoff, even when it falls inside week 4", async () => {
    const YEAR = 365 * DAY;
    // Hours ago at which each user's week 4 starts, all around a cutoff nine years back.
    const cutoff = 9 * YEAR;
    const straddling = await seedUser(cutoff + WEEK4 + 3 * DAY); // lost its first 3 days
    const intact = await seedUser(cutoff + WEEK4 - 1); // starts 1h after the cutoff
    const userIds = [straddling, intact];
    await event(straddling, "extension_opened", WEEK4 + 4 * DAY); // survives the prune
    await event(intact, "extension_opened", WEEK4 + 1, WEEK4 + DAY + 1);

    const runIds: string[] = [];
    const recordPrune = async (ranHoursAgo: number, pruneDays: number, deleted: number) => {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO ops_maintenance_runs (mode, report, ran_at)
         VALUES ('apply', $1, now() - make_interval(hours => $2)) RETURNING id`,
        [
          JSON.stringify({ product_events: { count: deleted, deleted, prune_days: pruneDays } }),
          ranHoursAgo,
        ],
      );
      runIds.push(rows[0]!.id);
    };
    const returns = async () => {
      const i = await collectHabitWeek4Inputs(db, { userIds });
      return { users: i.return_users, days: i.return_days };
    };
    try {
      // An apply run that found nothing to delete took nothing from anyone.
      await recordPrune(0, 365, 0);
      expect(await returns()).toEqual({ users: 2, days: 3 });

      await recordPrune(2 * DAY, 9 * 365 - 2, 5); // ran 2 days ago: cutoff nine years back
      expect(await returns()).toEqual({ users: 1, days: 2 });

      // A later run with a longer horizon does not bring the lost events back.
      await recordPrune(0, 10 * 365, 1);
      expect(await returns()).toEqual({ users: 1, days: 2 });
    } finally {
      await db.query(`DELETE FROM ops_maintenance_runs WHERE id = ANY($1::uuid[])`, [runIds]);
    }
  });

  it("is part of ops:report, independent of --days, and honours includeSynthetic", async () => {
    const smoke = await seedUser(30 * DAY, "alpha.local");
    await capture(smoke, WEEK4 + 1);

    const oneDay = await runAlphaReport(db, { days: 1 });
    const month = await runAlphaReport(db, { days: 30 });
    expect(month.habit_week4.detail).toEqual(oneDay.habit_week4.detail);
    const withSynthetic = await runAlphaReport(db, { days: 1, includeSynthetic: true });
    expect(
      withSynthetic.habit_week4.detail.eligible_users - oneDay.habit_week4.detail.eligible_users,
    ).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(withSynthetic.habit_week4)).not.toContain(SECRET_TEXT);
  });
});
