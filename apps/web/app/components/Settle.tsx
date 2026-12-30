"use client";

import { useEffect, useRef, type ComponentProps } from "react";

const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Where the layout puts a piece inside its container. Offsets ignore any slide still running. */
function place(piece: HTMLElement, container: HTMLElement): number {
  return piece.offsetParent === container ? piece.offsetTop : piece.offsetTop - container.offsetTop;
}

/**
 * The page's <main>. When something inside appears, leaves or changes order (a decision, a notice,
 * a deleted card), its direct children, and those of every `data-settle` element inside, slide from where they were
 * to their new place. The page itself changes at once and only the way there is drawn: everything
 * can be clicked from the first frame, and a change halfway continues from where things are.
 *
 * Nothing moves on load, when moving to another page, or with reduced motion.
 */
export function Settle(props: ComponentProps<"main">) {
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    const main = root.current;
    if (!main) return;
    const places = new WeakMap<Element, number>();
    const seen = new WeakSet<Element>(); // containers; a list can be a piece of the page and hold its own pieces

    function visit(moving: boolean) {
      for (const container of [main!, ...main!.querySelectorAll<HTMLElement>("[data-settle]")]) {
        const known = seen.has(container);
        seen.add(container);
        for (const piece of container.children) {
          if (!(piece instanceof HTMLElement)) continue;
          const now = place(piece, container);
          const before = places.get(piece);
          places.set(piece, now);
          if (!moving || !known || before === now) continue;
          const running = piece.getAnimations().find((animation) => animation.id === "settle");
          if (before === undefined) {
            if (!piece.hasAttribute("data-settle")) {
              piece.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { id: "settle", duration: 260, easing: EASE });
            }
            continue;
          }
          const drawn = running ? new DOMMatrixReadOnly(getComputedStyle(piece).transform).m42 : 0;
          const from = Math.max(-innerHeight, Math.min(innerHeight, before + drawn - now));
          running?.cancel();
          piece.animate([{ transform: `translateY(${from}px)` }, { transform: "none" }], { id: "settle", duration: 380, easing: EASE });
        }
      }
    }

    visit(false);
    // Runs before the browser paints the change, so nothing is ever seen jumping.
    const changes = new MutationObserver(() => visit(!reduced()));
    changes.observe(main, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
    // Growing text areas, late fonts or a turned phone: just learn the new places.
    const sizes = new ResizeObserver(() => visit(false));
    sizes.observe(main);
    return () => {
      changes.disconnect();
      sizes.disconnect();
    };
  }, []);

  return <main ref={root} {...props} />;
}
