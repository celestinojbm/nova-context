import type { CaptureFigureCopy } from "@/content/types";
import { Plate } from "../../iso/marks";
import { plate } from "../plate";
import { CaptureDrawing } from "./drawing";
import { HEIGHT, REST_VISUAL, WIDTH } from "./geometry";

export function CapturePoster({ copy }: { copy: CaptureFigureCopy }) {
  return (
    <div className="iso">
      <Plate {...plate(copy, "Fig 1")}>
        <svg className="iso-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={copy.atRest} focusable="false">
          <CaptureDrawing visual={REST_VISUAL} />
        </svg>
      </Plate>
    </div>
  );
}
