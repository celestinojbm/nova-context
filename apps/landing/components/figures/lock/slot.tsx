"use client";

import dynamic from "next/dynamic";
import { createContext, useContext } from "react";
import type { LockFigureCopy } from "@/content/types";
import { LockPoster } from "./poster";

const Words = createContext<LockFigureCopy | null>(null);

/** The still drawing, until the one that moves is here. */
function Waiting() {
  const copy = useContext(Words);
  return copy && <LockPoster copy={copy} />;
}

const LockInteractive = dynamic(() => import("./interactive"), { ssr: false, loading: Waiting });

export function LockSlot({ copy }: { copy: LockFigureCopy }) {
  return (
    <Words value={copy}>
      <LockInteractive copy={copy} />
    </Words>
  );
}
