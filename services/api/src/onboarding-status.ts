import {
  ONBOARDING_TARGET_SECONDS,
  type OnboardingStatusResponse,
  type OnboardingStep,
} from "@nova/schema";
import type pg from "pg";

/**
 * Estado del onboarding de un usuario (ROADMAP Horizonte 2: «Onboarding that
 * gets a stranger to first capture in under 5 minutes»). La definición de cada
 * paso está en `packages/schema/src/onboarding.ts`.
 *
 * Dos capas, para probar la lógica sin Postgres:
 *   - `collectOnboardingFacts` lee tres fechas de la base de datos;
 *   - `buildOnboardingStatus` las convierte en pasos, `next_step` y `completed`.
 *
 * Solo lee: no escribe eventos ni auditoría. La web lo consulta cada pocos
 * segundos mientras el usuario empareja la extensión.
 */

export interface OnboardingFacts {
  accountCreatedAt: Date;
  /**
   * Alta de la sesión de extensión viva más antigua (ni revocada ni
   * caducada), o null si ahora mismo no hay ninguna.
   */
  extensionConnectedAt: Date | null;
  /** Primera captura guardada, aunque ya no exista; null si nunca hubo. */
  firstCaptureAt: Date | null;
}

/** Pura: hechos → respuesta de `GET /v1/onboarding`. */
export function buildOnboardingStatus(facts: OnboardingFacts): OnboardingStatusResponse {
  const step = (id: OnboardingStep["id"], at: Date | null): OnboardingStep => ({
    id,
    done: at !== null,
    completed_at: at === null ? null : at.toISOString(),
  });
  const steps = [
    step("create_account", facts.accountCreatedAt),
    step("connect_extension", facts.extensionConnectedAt),
    step("first_capture", facts.firstCaptureAt),
  ];
  // El onboarding termina con la primera captura y no se reabre, aunque la
  // extensión se desconecte después.
  const completed = facts.firstCaptureAt !== null;
  return {
    steps,
    next_step: completed ? null : (steps.find((s) => !s.done)?.id ?? null),
    completed,
    target_seconds: ONBOARDING_TARGET_SECONDS,
  };
}

/**
 * Devuelve null si el usuario no existe o está borrado.
 *
 * «Alguna vez capturó» sale de dos sitios, porque ninguno basta solo: las
 * capturas que siguen existiendo, y el evento `capture` de la auditoría, que
 * sobrevive al borrado de la captura. Así quien borra su única captura no
 * vuelve a ver el onboarding.
 */
export async function collectOnboardingFacts(
  db: pg.Pool | pg.Client,
  userId: string,
): Promise<OnboardingFacts | null> {
  const { rows } = await db.query<{
    account_created_at: Date;
    extension_connected_at: Date | null;
    first_capture_at: Date | null;
  }>(
    `SELECT u.created_at AS account_created_at,
       (SELECT min(s.created_at) FROM sessions s
         WHERE s.user_id = u.id AND s.kind = 'extension'
           AND s.revoked_at IS NULL AND s.expires_at > now()) AS extension_connected_at,
       least(
         (SELECT min(m.created_at) FROM context_moments m WHERE m.user_id = u.id),
         (SELECT min(a.created_at) FROM audit_log a
           WHERE a.user_id = u.id AND a.event_type = 'capture')
       ) AS first_capture_at
     FROM users u
     WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    accountCreatedAt: row.account_created_at,
    extensionConnectedAt: row.extension_connected_at,
    firstCaptureAt: row.first_capture_at,
  };
}
