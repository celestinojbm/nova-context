import type { LockFigureCopy } from "@/content/types";
import { Plate } from "../../iso/marks";
import { plate } from "../plate";
import { LockDrawing } from "./drawing";
import { HEIGHT, REST_LOCK_VISUAL, WIDTH } from "./geometry";

export function LockPoster({ copy }: { copy: LockFigureCopy }) {
  return (
    <div className="iso">
      <Plate {...plate(copy, "Fig 2")}>
        <svg className="iso-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label={copy.atRest} focusable="false">
          <LockDrawing visual={REST_LOCK_VISUAL} exit={copy.exit} />
        </svg>
      </Plate>
    </div>
  );
}
