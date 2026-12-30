"use client";

import dynamic from "next/dynamic";
import { createContext, useContext } from "react";
import type { CaptureFigureCopy } from "@/content/types";
import { CapturePoster } from "./poster";

const Words = createContext<CaptureFigureCopy | null>(null);

/** The still drawing, until the one that moves is here. */
function Waiting() {
  const copy = useContext(Words);
  return copy && <CapturePoster copy={copy} />;
}

const CaptureInteractive = dynamic(() => import("./interactive"), { ssr: false, loading: Waiting });

export function CaptureSlot({ copy }: { copy: CaptureFigureCopy }) {
  return (
    <Words value={copy}>
      <CaptureInteractive copy={copy} />
    </Words>
  );
}
