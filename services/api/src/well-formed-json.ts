const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const repair = (s: string): string => s.replace(LONE_SURROGATE, "\uFFFD");

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Replace lone UTF-16 surrogates with U+FFFD in every string and key of a
 * parsed JSON value, in place; returns the value (a new one for a bare string).
 * Lengths do not change. Iterative: a 4 MB body can nest deeper than the call
 * stack. Anything that is not plain JSON is left alone.
 */
export function wellFormedJson(root: unknown): unknown {
  const holder: unknown[] = [root];
  const pending: Array<unknown[] | Record<string, unknown>> = [holder];
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") return repair(value);
    if (Array.isArray(value) || isPlainObject(value)) pending.push(value);
    return value;
  };
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = visit(node[i]);
      continue;
    }
    for (const key of Object.keys(node)) {
      const value = visit(node[key]);
      const fixed = repair(key);
      if (fixed !== key) delete node[key];
      node[fixed] = value;
    }
  }
  return holder[0];
}
