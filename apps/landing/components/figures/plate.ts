import type { FigureCopy } from "@/content/types";

const MARKS = ["lit", "edge", "dotted"] as const;

/** The words around a figure, at rest, in the language of the page. */
export const plate = (copy: FigureCopy<"rest">, fig: string) => ({
  fig,
  title: copy.title,
  hint: copy.hint,
  readout: copy.readouts.rest,
  keys: MARKS.map((mark) => ({ mark, label: copy.keys[mark] })),
  caption: copy.caption,
});
