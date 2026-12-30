"use client";

import dynamic from "next/dynamic";
import type { LandingCopy } from "@/content/types";

const HeroDemo = dynamic(() => import("./hero-demo").then((mod) => mod.HeroDemo), {
  ssr: false,
});

/** PromptBar draws on a canvas. Keep that tree off the server. */
export function HeroDemoSlot({ copy }: { copy: LandingCopy["demo"] }) {
  return (
    <div data-demo="" className="w-full max-w-xl min-h-[344px] min-[390px]:min-h-[324px] sm:min-h-[306px]">
      {/* Without scripts there is no demo, and no gap where it would be. */}
      <noscript dangerouslySetInnerHTML={{ __html: "<style>[data-demo]{display:none}</style>" }} />
      <HeroDemo copy={copy} />
    </div>
  );
}
