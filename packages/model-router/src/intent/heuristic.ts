import type { ParsedIntent } from "@nova/schema";
import type { IntentParseInput, IntentProvider } from "../types.js";
import { readSpanish } from "./heuristic-es.js";

/**
 * Deterministic rule-based intent parser. This is the terminal fallback in
 * the intent chain: no API key, no network, no failure mode. Quality ceiling
 * is deliberately modest — the LLM parser refines when configured.
 */

const TASK_PATTERNS =
  /\b(create (a )?task|add (a )?task|make (a )?task|to[- ]?do|todo|checklist|draft (a )?task)\b/i;
// With Spanish on, a bare "todo" means "all" ("guarda todo esto"), not a to-do.
const TASK_PATTERNS_BILINGUAL =
  /\b(create (a )?task|add (a )?task|make (a )?task|to[- ]do|checklist|draft (a )?task)\b/i;
const FOLLOW_UP_PATTERNS =
  /\b(remind me|follow[- ]?up|check back|circle back|reminder|later this week|next week|tomorrow)\b/i;
const RESEARCH_PATTERNS =
  /\b(research|compare|find out|investigate|look into|analy[sz]e|evaluate|dig into)\b/i;
const SAVE_PATTERNS =
  /\b(remember|save|keep|bookmark|store|preserve|capture|add) (this|it|that|the)?\b/i;

const HIGH_PRIORITY = /\b(urgent|asap|immediately|critical|important|high priority|right away)\b/i;
const LOW_PRIORITY = /\b(low priority|whenever|no rush|someday|eventually|not urgent)\b/i;

// "for/to/in/into (the|my) <name> project" or "project <name>". The greedy
// [\s\S]* prefix anchors the match to the LAST preposition before "project",
// so "a task to review this for the pricing project" yields "pricing".
const PROJECT_HINT_PATTERNS: RegExp[] = [
  /^[\s\S]*\b(?:for|to|in|into|under|on)\s+(?:the\s+|my\s+)?([\w][\w &'-]{0,60}?)\s+project\b/i,
  /\bproject\s+(?:called\s+|named\s+)?["']?([\w][\w &'-]{0,60}?)["']?(?:[.,;!]|$)/i,
];

export function extractProjectHint(text: string): string | null {
  for (const pattern of PROJECT_HINT_PATTERNS) {
    const match = pattern.exec(text);
    const hint = match?.[1]?.trim();
    if (hint) return hint;
  }
  return null;
}

const SUMMARY_MAX = 140;
const ELLIPSIS = "...";

/**
 * Corta a SUMMARY_MAX unidades UTF-16 con "..." sin partir un par surrogate
 * (una mitad suelta hace que Postgres rechace el jsonb de intent_parsed) y,
 * si hay un espacio en la mitad final del presupuesto, sin partir una palabra.
 * `text` ya viene con el espacio colapsado a " ".
 */
function truncate(text: string): string {
  if (text.length <= SUMMARY_MAX) return text;
  let cut = SUMMARY_MAX - ELLIPSIS.length;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  if (text[cut] !== " ") {
    const space = text.lastIndexOf(" ", cut - 1);
    if (space >= cut / 2) cut = space;
  }
  return `${text.slice(0, cut).trimEnd()}${ELLIPSIS}`;
}

function summarize(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "Captured context";
  const firstSentence = cleaned.split(/(?<=[.!?])\s/)[0] ?? cleaned;
  return truncate(firstSentence);
}

export interface HeuristicOptions {
  /** Also recognize Spanish instructions. Off keeps the English-only rules. */
  spanish?: boolean;
}

export class HeuristicIntentParser implements IntentProvider {
  readonly name = "heuristic";
  private readonly spanish: boolean;

  constructor(options: HeuristicOptions = {}) {
    this.spanish = options.spanish ?? false;
  }

  parseIntent(input: IntentParseInput): Promise<ParsedIntent> {
    const text = input.text.trim();
    const es = this.spanish ? readSpanish(text) : null;
    const taskPatterns = this.spanish ? TASK_PATTERNS_BILINGUAL : TASK_PATTERNS;

    let actionType: ParsedIntent["action_type"] = "unknown";
    let confidence = 0.3;
    if (taskPatterns.test(text) || es?.task) {
      actionType = "create_task";
      confidence = 0.8;
    } else if (FOLLOW_UP_PATTERNS.test(text) || es?.followUp) {
      actionType = "remind_follow_up";
      confidence = 0.7;
    } else if (RESEARCH_PATTERNS.test(text) || es?.research) {
      actionType = "research";
      confidence = 0.6;
    } else if (SAVE_PATTERNS.test(text) || es?.save) {
      actionType = "save_reference";
      confidence = 0.6;
    } else if (text.length > 0) {
      // A non-empty instruction with no recognized verb still means the user
      // chose to keep this context.
      actionType = "save_reference";
      confidence = 0.4;
    }

    const priority: ParsedIntent["priority_guess"] =
      es?.priority ??
      (HIGH_PRIORITY.test(text) ? "high" : LOW_PRIORITY.test(text) ? "low" : "normal");

    return Promise.resolve({
      action_type: actionType,
      project_hint: es?.projectHint ?? extractProjectHint(text),
      summary: summarize(text),
      priority_guess: priority,
      confidence,
      parser: "heuristic",
      model: null,
    });
  }
}
