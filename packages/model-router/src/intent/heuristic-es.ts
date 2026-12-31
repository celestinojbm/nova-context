import type { ParsedIntent } from "@nova/schema";

/**
 * Spanish rules for the heuristic parser, used only when the caller opts in.
 * Patterns run over lowercased text without diacritics, so typed or dictated
 * instructions match with or without accents ("añade" = "anade").
 */

const TASK =
  /\b(?:(?:anade|anadir|agrega|agregar|crea|crear|haz|hacer|apunta|apuntar|anota|anotar|registra|registrar|pon|poner)(?:lo|la|melo|mela|me)?(?: esto| eso)?(?: como)?(?: una?| otra)?(?: nueva)? tarea|como (?:una )?tarea|nueva tarea|(?:anade|agrega|apunta|anota|pon)\w*(?: esto| eso)? (?:a|en) (?:mis |las |la lista de )?tareas)\b|^tarea\b/;
const FOLLOW_UP = /\b(?:recuerdame|recordarme|recordatorio|avisame|(?:haz|hacer|da|dar) seguimiento)\b/;
const RESEARCH = /\b(?:investiga|investigar|compara|comparar|analiza|analizar|evalua|evaluar|averigua|averiguar)\b/;
const SAVE = /\b(?:guarda|guardar|guardalo|recuerda|recordar|conserva|archiva|captura)\b/;
const LOW_PRIORITY = /\b(?:sin prisa|sin urgencia|prioridad baja|no (?:es )?urgente|algun dia|cuando puedas)\b/;
const HIGH_PRIORITY = /\b(?:urgente|cuanto antes|importante|prioridad alta|de inmediato|inmediatamente)\b/;

/**
 * "proyecto Atlas", "proyecto de Marketing Q3". The name is the first word
 * plus any capitalized or numeric words that follow, so a dictated sentence
 * with no punctuation does not end up inside the hint.
 */
const PROJECT_HINT =
  /(?<![\p{L}\p{N}])[Pp]royecto\s+(?:(?:llamado|de|del)\s+)?["'«“]?([\p{L}\p{N}][\p{L}\p{N}_-]*(?:\s+[\p{Lu}\p{N}][\p{L}\p{N}_-]*)*)/u;
// Words that often follow "proyecto" in a sentence without naming it.
const NOT_A_NAME = new Set(
  "que de del la el los las este esta ese esa y o para con en a se es va no ya sigue tiene nuevo nueva".split(
    " ",
  ),
);

function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export interface SpanishSignals {
  task: boolean;
  followUp: boolean;
  research: boolean;
  save: boolean;
  priority: ParsedIntent["priority_guess"] | null;
  projectHint: string | null;
}

export function readSpanish(text: string): SpanishSignals {
  const folded = fold(text);
  const hint = PROJECT_HINT.exec(text.normalize("NFC"))?.[1];
  return {
    task: TASK.test(folded),
    followUp: FOLLOW_UP.test(folded),
    research: RESEARCH.test(folded),
    save: SAVE.test(folded),
    priority: LOW_PRIORITY.test(folded) ? "low" : HIGH_PRIORITY.test(folded) ? "high" : null,
    projectHint: hint && !NOT_A_NAME.has(fold(hint)) ? hint : null,
  };
}
