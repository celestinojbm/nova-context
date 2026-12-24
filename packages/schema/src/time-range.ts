import { z } from "zod";

/**
 * Instante ISO 8601 que llega en una petición y acaba en un `::timestamptz`.
 * `datetime()` admite valores que Postgres rechaza (año 0000, offsets de 16 h
 * o más o con 60 minutos o más, fracciones de segundo larguísimas): sin este
 * corte, una entrada inválida sería un 500 y no un 400. Postgres 16 admite hasta
 * 149 caracteres; 128 deja margen y no afecta a ningún instante real.
 */
export const instantParamSchema = z
  .string()
  .max(128)
  .datetime({ offset: true })
  .refine((v) => !v.startsWith("0000-") && !/[+-]((1[6-9]|2\d):?\d{2}|\d{2}:?[6-9]\d)$/.test(v), {
    message: "instant out of range",
  });

/**
 * Rangos de tiempo del timeline (Horizonte 2, "browse/search/filter").
 *
 * Son ventanas móviles hasta ahora, no días de calendario: el servidor no
 * conoce la zona horaria del usuario, y "hoy" calculado en UTC sería falso
 * para casi todos.
 */
export const TIME_RANGES = {
  "24h": { label: "Last 24 hours", hours: 24 },
  "7d": { label: "Last 7 days", hours: 7 * 24 },
  "30d": { label: "Last 30 days", hours: 30 * 24 },
} as const;
export type TimeRange = keyof typeof TIME_RANGES;

/** Valor de la URL → rango conocido; cualquier otra cosa es "sin filtro". */
export function parseTimeRange(value: unknown): TimeRange | null {
  return typeof value === "string" && Object.hasOwn(TIME_RANGES, value)
    ? (value as TimeRange)
    : null;
}

/** Límite inferior (`captured_after`) de un rango, relativo a `now`. */
export function capturedAfterFor(range: TimeRange, now: Date = new Date()): string {
  return new Date(now.getTime() - TIME_RANGES[range].hours * 3_600_000).toISOString();
}
