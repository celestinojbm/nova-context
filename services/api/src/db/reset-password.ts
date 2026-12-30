import pg from "pg";
import { loadEnv } from "../env.js";
import { operatorPasswordReset } from "../auth/operator-reset.js";

/**
 * Operator password reset (M7), for when the one-time link of
 * `auth:reset-token` will not do. With database + shell access:
 *
 *   NOVA_RESET_EMAIL=user@example.com NOVA_RESET_PASSWORD='new-password-here' \
 *     pnpm --filter @nova/api auth:reset-password
 *
 * Sets the new hash and revokes EVERY session and namespace token of that
 * account (the user signs in fresh everywhere). Works in production by design — it is the
 * documented recovery path. The new password never appears in logs or audit.
 */
const email = process.env.NOVA_RESET_EMAIL?.trim().toLowerCase();
const password = process.env.NOVA_RESET_PASSWORD;
if (!email || !password) {
  console.error("Set NOVA_RESET_EMAIL and NOVA_RESET_PASSWORD.");
  process.exit(1);
}
if (password.length < 10) {
  console.error("NOVA_RESET_PASSWORD must be at least 10 characters.");
  process.exit(1);
}

const env = loadEnv();
const client = new pg.Client({ connectionString: env.DATABASE_URL });
await client.connect();
try {
  const revoked = await operatorPasswordReset(client, email, password);
  if (!revoked) {
    console.error(`No account found for ${email}.`);
    process.exitCode = 1;
  } else {
    console.log(
      `Password reset for ${email}; ${revoked.sessions} session(s) and ${revoked.tokens} namespace token(s) revoked.`,
    );
  }
} finally {
  await client.end();
}
