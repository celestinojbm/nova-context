import { z } from "zod";

/**
 * Onboarding guiado (ROADMAP Horizonte 2: «Onboarding that gets a stranger to
 * first capture in under 5 minutes»). Contrato de `GET /v1/onboarding`: los
 * pasos que separan a una cuenta recién creada de su primera captura, en
 * orden, y cuál toca ahora. Solo estados y fechas: ni contenido capturado, ni
 * ids de capturas o de sesiones.
 *
 * Los pasos:
 *   - `create_account`: siempre hecho (quien pregunta ya tiene sesión).
 *   - `connect_extension`: hay una sesión de extensión viva AHORA (ni revocada
 *     ni caducada). No es «alguna vez emparejó»: si la sesión se revoca antes
 *     de la primera captura, el paso vuelve a estar pendiente, porque el
 *     usuario necesita otro código para poder capturar.
 *   - `first_capture`: el usuario guardó alguna captura alguna vez, aunque
 *     después la borrara.
 *
 * `completed` es `first_capture.done`: el onboarding termina con la primera
 * captura y no se reabre. Por eso `completed: true` puede convivir con
 * `connect_extension.done: false` (capturó y luego desconectó la extensión).
 * `next_step` es el primer paso pendiente, o null si `completed`.
 */
export const ONBOARDING_STEP_IDS = [
  "create_account",
  "connect_extension",
  "first_capture",
] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEP_IDS)[number];

/** El objetivo del roadmap: primera captura en menos de cinco minutos. */
export const ONBOARDING_TARGET_SECONDS = 300;

export const onboardingStepSchema = z
  .object({
    id: z.enum(ONBOARDING_STEP_IDS),
    done: z.boolean(),
    /** Cuándo se cumplió; null si está pendiente. */
    completed_at: z.string().datetime().nullable(),
  })
  .strict()
  .refine((s) => s.done === (s.completed_at !== null), {
    message: "completed_at must be set exactly when the step is done",
  });
export type OnboardingStep = z.infer<typeof onboardingStepSchema>;

export const onboardingStatusResponseSchema = z
  .object({
    /** Los tres pasos, siempre, en el orden de ONBOARDING_STEP_IDS. */
    steps: z.array(onboardingStepSchema).length(ONBOARDING_STEP_IDS.length),
    next_step: z.enum(ONBOARDING_STEP_IDS).nullable(),
    completed: z.boolean(),
    target_seconds: z.literal(ONBOARDING_TARGET_SECONDS),
  })
  .strict()
  .superRefine((status, ctx) => {
    status.steps.forEach((step, i) => {
      if (step.id !== ONBOARDING_STEP_IDS[i]) {
        ctx.addIssue({ code: "custom", path: ["steps", i, "id"], message: "steps out of order" });
      }
    });
    const firstCapture = status.steps.find((s) => s.id === "first_capture");
    if (status.completed !== Boolean(firstCapture?.done)) {
      ctx.addIssue({
        code: "custom",
        path: ["completed"],
        message: "completed must mirror the first_capture step",
      });
    }
    const expectedNext = status.completed
      ? null
      : (status.steps.find((s) => !s.done)?.id ?? null);
    if (status.next_step !== expectedNext) {
      ctx.addIssue({
        code: "custom",
        path: ["next_step"],
        message: "next_step must be the first pending step, or null once completed",
      });
    }
  });
export type OnboardingStatusResponse = z.infer<typeof onboardingStatusResponseSchema>;

/**
 * Origen http(s) sin nada más: ni credenciales, ni ruta, ni query, ni
 * fragmento. Host: nombre DNS, IPv4 o IPv6 entre corchetes. Con expresión
 * regular y no con `URL` porque este paquete no depende de DOM ni de Node.
 */
const ORIGIN_PATTERN =
  /^(https?):\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]{2,45}\])(?::(\d{1,5}))?\/?$/i;

/**
 * URL pública de la API que la web enseña en el paso de emparejar (la variable
 * `NOVA_PUBLIC_API_URL` de la web). La extensión apunta por defecto a
 * `http://localhost:3001`; en un despliegue real, quien llega de nuevas tiene
 * que cambiarla y hoy solo la conoce el operador.
 *
 * Devuelve el origen (`https://api.example.com`), que es justo lo que la
 * extensión antepone a `/v1/...`, o null si el valor falta o no sirve: no es
 * http(s), lleva credenciales, o trae ruta, query o fragmento. Ante la duda,
 * null: es mejor no enseñar nada que enseñar una URL que no empareja.
 */
export function onboardingApiUrlHint(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value || value.length > 300) return null;
  const match = ORIGIN_PATTERN.exec(value);
  if (!match) return null;
  const [, scheme, host, port] = match;
  if (port !== undefined && Number(port) > 65535) return null;
  return `${scheme!.toLowerCase()}://${host!.toLowerCase()}${port === undefined ? "" : `:${port}`}`;
}
