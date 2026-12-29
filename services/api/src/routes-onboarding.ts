import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { requireAuth } from "./auth/plugin.js";
import { buildOnboardingStatus, collectOnboardingFacts } from "./onboarding-status.js";

/**
 * GET /v1/onboarding — qué le falta a quien pregunta para su primera captura
 * (ROADMAP Horizonte 2). Lo consume el timeline de la web cuando está vacío.
 * Sirve con sesión web o de extensión; solo habla del propio usuario y solo
 * devuelve estados y fechas. Contrato: `onboardingStatusResponseSchema`.
 */
export function registerOnboardingRoutes(app: FastifyInstance, db: pg.Pool): void {
  app.get("/v1/onboarding", async (req, reply) => {
    const facts = await collectOnboardingFacts(db, requireAuth(req).userId);
    // La cuenta se borró entre la comprobación de la sesión y esta consulta.
    if (!facts) return reply.code(401).send({ error: "unauthorized" });
    return buildOnboardingStatus(facts);
  });
}
