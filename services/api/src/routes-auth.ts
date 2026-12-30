import {
  changePasswordRequestSchema,
  loginRequestSchema,
  pairingClaimRequestSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  signupRequestSchema,
  type CreateSessionResponse,
  type ListSessionsResponse,
  type MeResponse,
  type PairingCodeResponse,
} from "@nova/schema";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { Env } from "./env.js";
import { hashPassword, verifyPassword } from "./auth/passwords.js";
import type { RateLimiter } from "./auth/rate-limit.js";
import { requireAuth } from "./auth/plugin.js";
import {
  claimPairingCode,
  createPairingCode,
  createSession,
  revokeSession,
  sha256Hex,
} from "./auth/sessions.js";
import { randomBytes } from "node:crypto";

export interface AuthRouteDeps {
  db: pg.Pool;
  env: Env;
  /** M7: Redis-backed when REDIS_URL is set; in-memory fallback otherwise. */
  rateLimiter: RateLimiter;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { db, env, rateLimiter } = deps;
  const allowAttempt = (key: string) => rateLimiter.allow(key);

  function sessionLabel(req: FastifyRequest): string | null {
    const ua = req.headers["user-agent"];
    return typeof ua === "string" ? ua.slice(0, 120) : null;
  }

  async function audit(userId: string, eventType: string, detail: Record<string, unknown>) {
    await db.query(
      `INSERT INTO audit_log (user_id, event_type, detail) VALUES ($1, $2, $3)`,
      [userId, eventType, JSON.stringify(detail)],
    );
  }

  /** Namespace tokens (nvx_…) are credentials too: whatever cuts off every
   * other session cuts them off as well. */
  async function revokeNamespaceTokens(userId: string): Promise<number> {
    const { rowCount } = await db.query(
      `UPDATE namespace_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    return rowCount ?? 0;
  }

  app.post("/v1/auth/signup", async (req, reply) => {
    if (env.signupMode === "closed") {
      return reply.code(403).send({ error: "signup_closed" });
    }
    const parsed = signupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    if (!(await allowAttempt(`signup:${req.ip}`))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    if (env.signupMode === "invite") {
      // Missing code in production config ⇒ nothing matches ⇒ fail closed.
      if (!env.NOVA_ALPHA_INVITE_CODE || parsed.data.invite_code !== env.NOVA_ALPHA_INVITE_CODE) {
        return reply.code(403).send({ error: "invalid_invite_code" });
      }
    }

    const passwordHash = await hashPassword(parsed.data.password);
    let userId: string;
    try {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO users (email, display_name, password_hash)
         VALUES ($1, $2, $3) RETURNING id`,
        [parsed.data.email, parsed.data.display_name ?? null, passwordHash],
      );
      userId = rows[0]!.id;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return reply.code(409).send({ error: "email_taken" });
      }
      throw err;
    }
    // Every account starts with the same default project the dev seed used.
    await db.query(
      `INSERT INTO projects (user_id, name, description)
       VALUES ($1, 'Inbox', 'Default project for unsorted context moments')`,
      [userId],
    );
    const session = await createSession(db, {
      userId,
      kind: "web",
      ttlHours: env.NOVA_SESSION_TTL_HOURS,
      label: sessionLabel(req),
    });
    await audit(userId, "auth.signup", { mode: env.signupMode });
    const response: CreateSessionResponse = {
      token: session.token,
      expires_at: session.expiresAt,
      user: {
        id: userId,
        email: parsed.data.email,
        display_name: parsed.data.display_name ?? null,
      },
    };
    return reply.code(201).send(response);
  });

  app.post("/v1/auth/login", async (req, reply) => {
    const parsed = loginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request" });
    }
    if (!(await allowAttempt(`login:${req.ip}`))) {
      req.log.warn({ event: "login_rate_limited" }, "login rate limited");
      return reply.code(429).send({ error: "rate_limited" });
    }
    const { rows } = await db.query<{
      id: string;
      email: string;
      display_name: string | null;
      password_hash: string | null;
    }>(
      `SELECT id, email, display_name, password_hash FROM users
       WHERE email = $1 AND deleted_at IS NULL`,
      [parsed.data.email],
    );
    const user = rows[0];
    // Verify against a real hash even when the user is unknown, so response
    // timing does not reveal which emails exist.
    const ok = user
      ? await verifyPassword(parsed.data.password, user.password_hash)
      : await verifyPassword(parsed.data.password, DUMMY_HASH).then(() => false);
    if (!user || !ok) {
      // Security event: outcome only — never the email or password.
      req.log.warn({ event: "login_failed" }, "login failed");
      return reply.code(401).send({ error: "invalid_credentials" });
    }
    const session = await createSession(db, {
      userId: user.id,
      kind: "web",
      ttlHours: env.NOVA_SESSION_TTL_HOURS,
      label: sessionLabel(req),
    });
    await audit(user.id, "auth.login", { kind: "web" });
    const response: CreateSessionResponse = {
      token: session.token,
      expires_at: session.expiresAt,
      user: { id: user.id, email: user.email, display_name: user.display_name },
    };
    return response;
  });

  app.post("/v1/auth/logout", async (req) => {
    const auth = requireAuth(req);
    await revokeSession(db, auth.sessionId, auth.userId);
    await audit(auth.userId, "auth.logout", { kind: auth.kind });
    return { ok: true };
  });

  app.get("/v1/auth/me", async (req, reply) => {
    const auth = requireAuth(req);
    const { rows } = await db.query<{
      email: string;
      display_name: string | null;
      created_at: Date;
      expires_at: Date;
    }>(
      `SELECT u.email, u.display_name, s.created_at, s.expires_at
       FROM users u JOIN sessions s ON s.user_id = u.id
       WHERE u.id = $1 AND s.id = $2`,
      [auth.userId, auth.sessionId],
    );
    const row = rows[0];
    if (!row) return reply.code(401).send({ error: "unauthorized" });
    const response: MeResponse = {
      user: { id: auth.userId, email: row.email, display_name: row.display_name },
      session: {
        id: auth.sessionId,
        kind: auth.kind,
        created_at: row.created_at.toISOString(),
        expires_at: row.expires_at.toISOString(),
      },
    };
    return response;
  });

  /** Minted from a signed-in WEB session only: an extension token must not
   * be able to breed further credentials. */
  app.post("/v1/auth/pairing-codes", async (req, reply) => {
    const auth = requireAuth(req);
    if (auth.kind !== "web") {
      return reply.code(403).send({ error: "web_session_required" });
    }
    const { code, expiresAt } = await createPairingCode(db, auth.userId);
    const response: PairingCodeResponse = { code, expires_at: expiresAt };
    return reply.code(201).send(response);
  });

  app.post("/v1/auth/pairing/claim", async (req, reply) => {
    const parsed = pairingClaimRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request" });
    }
    if (!(await allowAttempt(`pair:${req.ip}`))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    const claimed = await claimPairingCode(db, parsed.data.code);
    if (!claimed) {
      return reply.code(401).send({ error: "invalid_or_expired_code" });
    }
    const { rows } = await db.query<{ email: string; display_name: string | null }>(
      `SELECT email, display_name FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [claimed.userId],
    );
    const user = rows[0];
    if (!user) return reply.code(401).send({ error: "invalid_or_expired_code" });
    const session = await createSession(db, {
      userId: claimed.userId,
      kind: "extension",
      ttlHours: env.NOVA_EXTENSION_SESSION_TTL_HOURS,
      label: "browser extension",
    });
    await audit(claimed.userId, "auth.extension.paired", {});
    const response: CreateSessionResponse = {
      token: session.token,
      expires_at: session.expiresAt,
      user: { id: claimed.userId, email: user.email, display_name: user.display_name },
    };
    return reply.code(201).send(response);
  });

  /** M7: password change. Verifies the current password, swaps the hash,
   * and revokes every OTHER session — a stolen session cannot survive a
   * password rotation. Web sessions only. */
  app.post("/v1/auth/password", async (req, reply) => {
    const auth = requireAuth(req);
    if (auth.kind !== "web") {
      return reply.code(403).send({ error: "web_session_required" });
    }
    const parsed = changePasswordRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
    }
    if (!(await allowAttempt(`password:${req.ip}`))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    const { rows } = await db.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [auth.userId],
    );
    const ok =
      rows.length > 0 &&
      (await verifyPassword(parsed.data.current_password, rows[0]!.password_hash));
    if (!ok) {
      return reply.code(401).send({ error: "invalid_credentials" });
    }
    const newHash = await hashPassword(parsed.data.new_password);
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [
      newHash,
      auth.userId,
    ]);
    const revoked = await db.query(
      `UPDATE sessions SET revoked_at = now()
       WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL`,
      [auth.userId, auth.sessionId],
    );
    const revokedTokens = await revokeNamespaceTokens(auth.userId);
    await audit(auth.userId, "auth.password.change", {
      revoked_sessions: revoked.rowCount ?? 0,
      revoked_tokens: revokedTokens,
    });
    return {
      changed: true,
      revoked_sessions: revoked.rowCount ?? 0,
      revoked_tokens: revokedTokens,
    };
  });

  /**
   * M11 self-service password reset. Alpha has no email sender, so the
   * token is DELIVERED BY THE OPERATOR: the request leg records the
   * request and mints a token (stored hashed, 30-minute TTL, single use);
   * the operator retrieves and hands over the reset URL out-of-band via
   * `pnpm --filter @nova/api auth:reset-token <email>`. The response is
   * identical whether or not the email exists — no account enumeration.
   */
  app.post("/v1/auth/password-reset/request", async (req, reply) => {
    const parsed = passwordResetRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request" });
    }
    if (!(await allowAttempt(`pwreset-req:${req.ip}`))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL`,
      [parsed.data.email.toLowerCase()],
    );
    if (rows.length) {
      const userId = rows[0]!.id;
      const token = `nova_reset_${randomBytes(32).toString("base64url")}`;
      await db.query(
        `INSERT INTO password_resets (user_id, token_hash, expires_at)
         VALUES ($1, $2, now() + interval '30 minutes')`,
        [userId, sha256Hex(token)],
      );
      // Audited without the token; the security log line carries no
      // identifiers beyond the event itself.
      await audit(userId, "auth.password.reset_requested", {});
      req.log.info({ event: "password_reset_requested" }, "password reset requested");
      // The token is NOT returned here — the operator command prints it.
    }
    return reply.code(202).send({
      accepted: true,
      delivery: "operator",
      message:
        "If that account exists, a reset was recorded. In the private alpha, the operator delivers the reset link out-of-band.",
    });
  });

  app.post("/v1/auth/password-reset/confirm", async (req, reply) => {
    const parsed = passwordResetConfirmSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request" });
    }
    if (!(await allowAttempt(`pwreset-confirm:${req.ip}`))) {
      return reply.code(429).send({ error: "rate_limited" });
    }
    // Atomic single-use claim: expired, unknown, or replayed tokens all
    // fail identically.
    const claim = await db.query<{ user_id: string }>(
      `UPDATE password_resets SET used_at = now()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING user_id`,
      [sha256Hex(parsed.data.token)],
    );
    if (!claim.rowCount) {
      return reply.code(400).send({ error: "invalid_or_expired_token" });
    }
    const userId = claim.rows[0]!.user_id;
    const newHash = await hashPassword(parsed.data.new_password);
    await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [newHash, userId]);
    // Every existing session and namespace token dies — whoever reset the
    // password holds the only way in now.
    const revoked = await db.query(
      `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    await audit(userId, "auth.password.reset_completed", {
      revoked_sessions: revoked.rowCount ?? 0,
      revoked_tokens: await revokeNamespaceTokens(userId),
    });
    req.log.info({ event: "password_reset_completed" }, "password reset completed");
    return { reset: true };
  });

  /** M7: panic button — sign out every other device/session at once, and
   * revoke the tokens given to assistants. */
  app.post("/v1/auth/sessions/revoke-all", async (req) => {
    const auth = requireAuth(req);
    const revoked = await db.query(
      `UPDATE sessions SET revoked_at = now()
       WHERE user_id = $1 AND id != $2 AND revoked_at IS NULL`,
      [auth.userId, auth.sessionId],
    );
    const revokedTokens = await revokeNamespaceTokens(auth.userId);
    await audit(auth.userId, "auth.sessions.revoke_all", {
      revoked_sessions: revoked.rowCount ?? 0,
      revoked_tokens: revokedTokens,
    });
    return { revoked: revoked.rowCount ?? 0, revoked_tokens: revokedTokens };
  });

  app.get("/v1/auth/sessions", async (req) => {
    const auth = requireAuth(req);
    const { rows } = await db.query(
      `SELECT id, kind, label, created_at, last_used_at, expires_at
       FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC`,
      [auth.userId],
    );
    const response: ListSessionsResponse = {
      items: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        created_at: r.created_at.toISOString(),
        last_used_at: r.last_used_at.toISOString(),
        expires_at: r.expires_at.toISOString(),
        current: r.id === auth.sessionId,
      })),
    };
    return response;
  });

  app.delete("/v1/auth/sessions/:id", async (req, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(404).send({ error: "not_found" });
    const auth = requireAuth(req);
    const revoked = await revokeSession(db, params.data.id, auth.userId);
    if (!revoked) return reply.code(404).send({ error: "not_found" });
    await audit(auth.userId, "auth.session.revoke", {
      self: params.data.id === auth.sessionId,
    });
    return { revoked: true };
  });
}

/** Pre-computed scrypt hash of an unguessable value; used to equalize login
 * timing for unknown emails. */
const DUMMY_HASH =
  "scrypt$131072$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
