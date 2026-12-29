import pg from "pg";
import { loadEnv } from "../env.js";
import { parseCostPrices } from "../ops/cost-per-user.js";
import { runAlphaReport } from "../ops/report.js";

/**
 * M13 operator command: aggregated alpha usage/friction report.
 *
 *   pnpm --filter @nova/api ops:report            # last 14 days
 *   pnpm --filter @nova/api ops:report -- --days=30
 *   pnpm --filter @nova/api ops:report -- --include-synthetic   # count smoke/dev accounts in alpha_bar / habit_week4 / live_bar / onboarding / asr_quality
 *   pnpm --filter @nova/api ops:report -- --cost-prices='{"asr_per_call_usd":0.002}'
 */
const daysArg = process.argv.find((a) => a.startsWith("--days="));
const days = daysArg ? Number.parseInt(daysArg.split("=")[1]!, 10) : 14;
const includeSynthetic = process.argv.includes("--include-synthetic");
const costPricesArg = process.argv.find((a) => a.startsWith("--cost-prices="));
let costPrices: ReturnType<typeof parseCostPrices> | undefined;
try {
  costPrices = costPricesArg
    ? parseCostPrices(costPricesArg.slice("--cost-prices=".length))
    : undefined;
} catch (err) {
  console.error("ops:report failed:", (err as Error).message);
  process.exit(1);
}

const env = loadEnv();
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 2 });

runAlphaReport(db, {
  days,
  mediaWarnMb: env.NOVA_MEDIA_WARN_MB,
  includeSynthetic,
  costPrices,
})
  .then((report) => {
    console.log(JSON.stringify(report, null, 2));
    return db.end();
  })
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error("ops:report failed:", (err as Error).message);
    await db.end().catch(() => undefined);
    process.exit(1);
  });
