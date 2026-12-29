import { describe, expect, it } from "vitest";
import {
  ONBOARDING_STEP_IDS,
  ONBOARDING_TARGET_SECONDS,
  onboardingApiUrlHint,
  onboardingStatusResponseSchema,
  type OnboardingStatusResponse,
} from "./onboarding.js";

const AT = "2026-12-28T10:00:00.000Z";

function status(overrides: Partial<OnboardingStatusResponse> = {}): unknown {
  return {
    steps: [
      { id: "create_account", done: true, completed_at: AT },
      { id: "connect_extension", done: false, completed_at: null },
      { id: "first_capture", done: false, completed_at: null },
    ],
    next_step: "connect_extension",
    completed: false,
    target_seconds: ONBOARDING_TARGET_SECONDS,
    ...overrides,
  };
}

describe("onboardingStatusResponseSchema", () => {
  it("el objetivo del roadmap son cinco minutos", () => {
    expect(ONBOARDING_TARGET_SECONDS).toBe(300);
    expect(ONBOARDING_STEP_IDS).toEqual(["create_account", "connect_extension", "first_capture"]);
  });

  it("acepta una cuenta recién creada", () => {
    expect(onboardingStatusResponseSchema.parse(status())).toMatchObject({
      next_step: "connect_extension",
      completed: false,
    });
  });

  it("acepta el onboarding completo, también con la extensión ya desconectada", () => {
    const done = (connected: boolean) =>
      status({
        steps: [
          { id: "create_account", done: true, completed_at: AT },
          { id: "connect_extension", done: connected, completed_at: connected ? AT : null },
          { id: "first_capture", done: true, completed_at: AT },
        ],
        next_step: null,
        completed: true,
      });
    expect(onboardingStatusResponseSchema.safeParse(done(true)).success).toBe(true);
    expect(onboardingStatusResponseSchema.safeParse(done(false)).success).toBe(true);
  });

  it("rechaza pasos de menos, de más, desordenados o desconocidos", () => {
    const steps = (status() as OnboardingStatusResponse).steps;
    const bad: unknown[] = [
      status({ steps: steps.slice(0, 2) }),
      status({ steps: [...steps, steps[2]!] }),
      status({ steps: [steps[1]!, steps[0]!, steps[2]!] }),
      status({
        steps: [steps[0]!, steps[1]!, { ...steps[2]!, id: "install" as never }],
      }),
    ];
    for (const value of bad) {
      expect(onboardingStatusResponseSchema.safeParse(value).success).toBe(false);
    }
  });

  it("rechaza un paso hecho sin fecha y uno pendiente con fecha", () => {
    const steps = (status() as OnboardingStatusResponse).steps;
    expect(
      onboardingStatusResponseSchema.safeParse(
        status({ steps: [{ ...steps[0]!, completed_at: null }, steps[1]!, steps[2]!] }),
      ).success,
    ).toBe(false);
    expect(
      onboardingStatusResponseSchema.safeParse(
        status({ steps: [steps[0]!, { ...steps[1]!, completed_at: AT }, steps[2]!] }),
      ).success,
    ).toBe(false);
  });

  it("rechaza un next_step o un completed que no salen de los pasos", () => {
    const bad: unknown[] = [
      status({ next_step: "first_capture" }), // el primero pendiente es connect_extension
      status({ next_step: null }), // quedan pasos
      status({ completed: true }), // first_capture no está hecho
      status({ target_seconds: 600 as never }),
      { ...(status() as object), user_id: "x" }, // strict: sin campos de más
    ];
    for (const value of bad) {
      expect(onboardingStatusResponseSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe("onboardingApiUrlHint", () => {
  it("devuelve el origen de una URL http(s) limpia", () => {
    expect(onboardingApiUrlHint("https://api.nova.example")).toBe("https://api.nova.example");
    expect(onboardingApiUrlHint("  https://api.nova.example/  ")).toBe("https://api.nova.example");
    expect(onboardingApiUrlHint("http://localhost:3001")).toBe("http://localhost:3001");
    expect(onboardingApiUrlHint("http://127.0.0.1:3001/")).toBe("http://127.0.0.1:3001");
    expect(onboardingApiUrlHint("http://[::1]:3001")).toBe("http://[::1]:3001");
    expect(onboardingApiUrlHint("HTTPS://API.Nova.Example:8443")).toBe(
      "https://api.nova.example:8443",
    );
  });

  it("devuelve null si falta", () => {
    for (const missing of [undefined, null, "", "   "]) {
      expect(onboardingApiUrlHint(missing)).toBeNull();
    }
  });

  it("devuelve null ante lo que no emparejaría o no debe enseñarse", () => {
    const bad = [
      "api.nova.example", // sin esquema
      "ftp://api.nova.example",
      "javascript:alert(1)",
      "https://user:secret@api.nova.example", // credenciales
      "https://user@api.nova.example",
      "https://api.nova.example/v1", // la extensión ya añade /v1
      "https://api.nova.example/?token=abc",
      "https://api.nova.example?token=abc",
      "https://api.nova.example/#x",
      "https://api.nova.example//",
      "https://",
      "https://api.nova.example:99999", // puerto imposible
      "https://api.nova.example:", // puerto vacío
      "https://api..nova.example",
      "https://-api.nova.example",
      "https://api.nova.example\nhttps://evil.example", // una sola línea
      "https://api.nova.example <script>",
      `https://${"a".repeat(64)}.example`, // etiqueta DNS de más de 63
      `https://${"a.".repeat(160)}example`, // más de 300 caracteres
    ];
    for (const value of bad) expect(onboardingApiUrlHint(value), value).toBeNull();
  });
});
