import type { ClientBase } from "pg";
import { hashPassword } from "./passwords.js";

/** Sets an account's password and cuts off every credential it had: sessions
 * (web and extension) and namespace tokens. Null if there is no such account. */
export async function operatorPasswordReset(
  client: ClientBase,
  email: string,
  password: string,
): Promise<{ sessions: number; tokens: number } | null> {
  const hash = await hashPassword(password);
  await client.query("BEGIN");
  try {
    const user = await client.query<{ id: string }>(
      `UPDATE users SET password_hash = $1 WHERE email = $2 AND deleted_at IS NULL RETURNING id`,
      [hash, email],
    );
    const userId = user.rows[0]?.id;
    if (!userId) {
      await client.query("ROLLBACK");
      return null;
    }
    const sessions = await client.query(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    const tokens = await client.query(
      `UPDATE namespace_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    const revoked = { sessions: sessions.rowCount ?? 0, tokens: tokens.rowCount ?? 0 };
    await client.query(
      `INSERT INTO audit_log (user_id, event_type, detail) VALUES ($1, 'auth.password.reset', $2)`,
      [
        userId,
        JSON.stringify({ by: "operator", revoked_sessions: revoked.sessions, revoked_tokens: revoked.tokens }),
      ],
    );
    await client.query("COMMIT");
    return revoked;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}
