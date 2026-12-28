import { onboardingStatusResponseSchema } from "@nova/schema";
import { describe, expect, it } from "vitest";
import { buildOnboardingStatus, type OnboardingFacts } from "./onboarding-status.js";

const SIGNUP = new Date("2026-12-28T10:00:00.000Z");
const PAIRED = new Date("2026-12-28T10:02:00.000Z");
const CAPTURED = new Date("2026-12-28T10:04:00.000Z");

const facts = (overrides: Partial<OnboardingFacts> = {}): OnboardingFacts => ({
  accountCreatedAt: SIGNUP,
  extensionConnectedAt: null,
  firstCaptureAt: null,
  ...overrides,
});

describe("buildOnboardingStatus", () => {
  it("cuenta recién creada: toca conectar la extensión", () => {
    expect(buildOnboardingStatus(facts())).toEqual({
      steps: [
        { id: "create_account", done: true, completed_at: "2026-12-28T10:00:00.000Z" },
        { id: "connect_extension", done: false, completed_at: null },
        { id: "first_capture", done: false, completed_at: null },
      ],
      next_step: "connect_extension",
      completed: false,
      target_seconds: 300,
    });
  });

  it("extensión conectada: toca la primera captura", () => {
    const status = buildOnboardingStatus(facts({ extensionConnectedAt: PAIRED }));
    expect(status.next_step).toBe("first_capture");
    expect(status.completed).toBe(false);
    expect(status.steps[1]).toEqual({
      id: "connect_extension",
      done: true,
      completed_at: "2026-12-28T10:02:00.000Z",
    });
  });

  it("primera captura hecha: completo y sin paso siguiente", () => {
    const status = buildOnboardingStatus(
      facts({ extensionConnectedAt: PAIRED, firstCaptureAt: CAPTURED }),
    );
    expect(status.completed).toBe(true);
    expect(status.next_step).toBeNull();
    expect(status.steps.map((s) => s.done)).toEqual([true, true, true]);
    expect(status.steps[2]!.completed_at).toBe("2026-12-28T10:04:00.000Z");
  });

  it("capturó y luego desconectó la extensión: sigue completo, no se reabre", () => {
    const status = buildOnboardingStatus(facts({ firstCaptureAt: CAPTURED }));
    expect(status.completed).toBe(true);
    expect(status.next_step).toBeNull();
    expect(status.steps.map((s) => s.done)).toEqual([true, false, true]);
  });

  it("cualquier combinación de hechos cumple el contrato publicado", () => {
    for (const extensionConnectedAt of [null, PAIRED]) {
      for (const firstCaptureAt of [null, CAPTURED]) {
        const status = buildOnboardingStatus(facts({ extensionConnectedAt, firstCaptureAt }));
        expect(onboardingStatusResponseSchema.safeParse(status).success).toBe(true);
      }
    }
  });
});
