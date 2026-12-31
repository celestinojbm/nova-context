import { describe, expect, it } from "vitest";
import { HeuristicIntentParser } from "./heuristic.js";
import { IntentRouter } from "./router.js";

const spanish = new HeuristicIntentParser({ spanish: true });
const parse = (text: string) => spanish.parseIntent({ text });

const GOLDEN: Array<[string, string, string | null, string]> = [
  [
    "Añade como tarea del proyecto Atlas: revisar el presupuesto de marketing antes del jueves",
    "create_task",
    "Atlas",
    "normal",
  ],
  ["anade como tarea del proyecto atlas revisar el presupuesto", "create_task", "atlas", "normal"],
  ["Apúntalo como tarea, es urgente", "create_task", null, "high"],
  ["Crea una nueva tarea en el proyecto de Marketing Q3", "create_task", "Marketing Q3", "normal"],
  ["Tarea: llamar al proveedor cuanto antes", "create_task", null, "high"],
  ["Ponlo en mis tareas, sin prisa", "create_task", null, "low"],
  ["Recuérdame revisar esto la semana que viene", "remind_follow_up", null, "normal"],
  ["Haz seguimiento con Acme, no es urgente", "remind_follow_up", null, "low"],
  [
    "Compara el presupuesto de marketing del proyecto Atlas con el trimestre anterior",
    "research",
    "Atlas",
    "normal",
  ],
  ["Investiga alternativas a este proveedor", "research", null, "normal"],
  ['Guarda todo esto en el proyecto "Huerto"', "save_reference", "Huerto", "normal"],
  ["El proyecto va bien, este proyecto es importante", "save_reference", null, "high"],
  // English keeps working with Spanish on.
  ["add a task to review this for the pricing project, ASAP", "create_task", "pricing", "high"],
  ["Remind me to check back on this next week", "remind_follow_up", null, "normal"],
];

describe("HeuristicIntentParser with Spanish rules", () => {
  it.each(GOLDEN)("%s", async (text, action_type, project_hint, priority_guess) => {
    const intent = await parse(text);
    expect(intent).toMatchObject({ action_type, project_hint, priority_guess });
  });

  it("matches decomposed (NFD) input, as some keyboards and dictation produce", async () => {
    const intent = await parse("Añade una tarea al proyecto Diseño".normalize("NFD"));
    expect(intent).toMatchObject({ action_type: "create_task", project_hint: "Diseño" });
  });

  it("leaves Spanish instructions unrecognized unless asked for", async () => {
    for (const parser of [new HeuristicIntentParser(), new HeuristicIntentParser({})]) {
      const intent = await parser.parseIntent({ text: GOLDEN[0]![0] });
      expect(intent).toMatchObject({
        action_type: "save_reference",
        project_hint: null,
        confidence: 0.4,
      });
    }
    const { intent } = await new IntentRouter([]).parse({ text: GOLDEN[0]![0] });
    expect(intent.action_type).toBe("save_reference");
  });

  it("is passed through by the router", async () => {
    const { intent } = await new IntentRouter([], { spanish: true }).parse({ text: GOLDEN[0]![0] });
    expect(intent).toMatchObject({ action_type: "create_task", project_hint: "Atlas" });
  });
});
