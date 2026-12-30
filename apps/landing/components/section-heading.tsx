"use client";

import { Fragment, useEffect, useRef } from "react";

/**
 * Section title. Its words come up one after another the first time it is scrolled into view. A
 * title that is already on screen, or without JavaScript, is simply there. The hero h1 never moves.
 */
export function SectionHeading({ children }: { children: string }) {
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const el = title.current;
    if (!el || el.getBoundingClientRect().top < innerHeight) return;
    const watch = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      watch.disconnect();
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      el.querySelectorAll("[data-piece]").forEach((word, index) => {
        word.animate([{ opacity: 0.4, transform: "translateY(0.2em)" }, { opacity: 1, transform: "none" }], {
          duration: 620,
          delay: 80 + index * 35,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "backwards",
        });
      });
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  return (
    <h2 ref={title} className="section-title">
      {children.split(" ").map((word, index) => (
        <Fragment key={index}>
          {index > 0 && " "}
          <span className="inline-block" data-piece>
            {word}
          </span>
        </Fragment>
      ))}
    </h2>
  );
}
