"use client";

import { useEffect, useRef } from "react";

export interface SectionLink {
  id: string;
  label: string;
}

/** The links to the sections. One mark slides to the section on screen and shows where you are. */
export function SectionNav({ items }: { items: SectionLink[] }) {
  const nav = useRef<HTMLElement>(null);
  const mark = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const bar = nav.current;
    const line = mark.current;
    if (!bar || !line) return;
    const links = [...bar.querySelectorAll("a")];
    const sections = [...document.querySelectorAll<HTMLElement>("section[id]")];
    let frame = 0;
    let shown = false;

    const place = () => {
      frame = 0;
      const reading = innerHeight * 0.45;
      const here = sections.filter((section) => section.getBoundingClientRect().top <= reading).at(-1);
      const link = links.find((candidate) => candidate.hash === `#${here?.id}`);
      for (const candidate of links) {
        if (candidate === link) candidate.setAttribute("aria-current", "true");
        else candidate.removeAttribute("aria-current");
      }
      line.style.opacity = link ? "1" : "0";
      if (link) {
        const to = `translate(${link.offsetLeft}px, ${link.offsetTop + link.offsetHeight}px) scaleX(${link.offsetWidth / 100})`;
        // It appears under its link; only from then on does it travel.
        if (!shown) line.style.transition = "opacity 160ms ease-out";
        line.style.transform = to;
        if (!shown) {
          void line.offsetWidth;
          line.style.transition = "";
        }
      }
      shown = Boolean(link);
    };
    const ask = () => {
      frame ||= requestAnimationFrame(place);
    };
    const sizes = new ResizeObserver(ask);
    sizes.observe(bar);
    addEventListener("scroll", ask, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      removeEventListener("scroll", ask);
    };
  }, []);

  return (
    <nav ref={nav} className="relative flex max-w-full flex-wrap gap-x-8 gap-y-2 text-lg text-[#A1A1A1] max-md:order-2">
      {items.map((item) => (
        <a
          key={item.id}
          href={`#${item.id}`}
          className="transition-colors duration-150 hover:text-[#EDEDED] active:text-white aria-[current]:text-[#EDEDED]"
        >
          {item.label}
        </a>
      ))}
      <span ref={mark} className="section-mark" aria-hidden="true" />
    </nav>
  );
}
