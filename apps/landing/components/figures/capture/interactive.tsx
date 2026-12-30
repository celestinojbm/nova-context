"use client";

import * as React from "react";
import { Plate } from "../../iso/marks";
import { follow, moved, useInView, useLoop, useReadout } from "../../iso/live";
import { CaptureDrawing } from "./drawing";
import { CAPTION, CAPTURE_KEYS, HEIGHT, REST_VISUAL, WIDTH, visualOf } from "./geometry";
import { REST_POSE, REST_READOUT, readoutOf, stepCapture, TOUR, tourAt, type CaptureInput, type CapturePose } from "./model";

function paint(scope: HTMLElement | null, pose: CapturePose, say: (text: string) => void) {
  if (!scope) return;
  const visual = visualOf(pose);
  const group = (name: string, transform: string) => scope.querySelector(`[data-part="${name}"]`)?.setAttribute("transform", transform);
  group("stem", visual.plunger);
  group("cap", visual.plunger);
  group("stamp", visual.stamp);
  group("bolt", visual.bolt);
  group("card", visual.card);
  scope.querySelector('[data-part="needle"]')?.setAttribute("d", visual.needle);
  scope.querySelector('[data-part="coil-back"]')?.setAttribute("d", visual.coilBack);
  scope.querySelector('[data-part="coil-front"]')?.setAttribute("d", visual.coilFront);
  scope.querySelector('[data-part="glass"] .iso-solid')?.toggleAttribute("data-lit", visual.glassLit);
  scope.querySelector('[data-part="die"] .iso-solid')?.toggleAttribute("data-lit", visual.dieLit);
  say(readoutOf(pose));
}

export default function CaptureInteractive() {
  const { anchor, say } = useReadout<HTMLDivElement>();
  const inView = useInView(anchor);
  const pose = React.useRef<CapturePose>({ ...REST_POSE });
  const input = React.useRef<CaptureInput>({ talk: 0, arm: 0, seen: 0, said: false });
  const touched = React.useRef(false);
  const clock = React.useRef(0);
  const sayRef = React.useRef(say);
  sayRef.current = say;

  // Two rounds show how it works; then it rests until someone uses it or scrolls back to it.
  const settle = useLoop((dt, calm) => {
    const touring = !touched.current && !calm && clock.current < TOUR;
    const desired = touring ? tourAt(clock.current) : input.current;
    if (touring) clock.current += dt;
    const before = pose.current;
    pose.current = stepCapture(before, desired, dt, calm, follow);
    paint(anchor.current, pose.current, sayRef.current);
    return touring || moved(before, pose.current);
  }, inView);

  React.useEffect(() => {
    if (!inView) clock.current = 0;
  }, [inView]);

  // The caption speaks to screen readers only once the person is the one moving the pieces.
  const mark = () => {
    touched.current = true;
    anchor.current?.closest(".iso-plate")?.querySelector("[data-readout]")?.setAttribute("aria-live", "polite");
  };

  return (
    <div className="iso">
      <Plate
        fig="Fig 1"
        title="Banco de captura"
        hint="Mantén para hablar · pulsa el perno"
        readout={REST_READOUT}
        keys={CAPTURE_KEYS}
        caption={CAPTION}
      >
        <div
          ref={anchor}
          tabIndex={0}
          role="application"
          aria-label="Banco de captura. Mantén espacio para hablar, intro mueve el perno y escape vuelve al reposo."
          onKeyDown={(event) => {
            if (event.key === " " && !event.repeat) {
              event.preventDefault();
              mark();
              input.current.talk = 1;
              input.current.said = true;
              settle();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              mark();
              input.current.arm = input.current.arm > 0.5 ? 0 : 1;
              settle();
            }
            if (event.key === "Escape") {
              mark();
              input.current = { talk: 0, arm: 0, seen: 0, said: false };
              settle();
            }
          }}
          onKeyUp={(event) => {
            if (event.key === " ") {
              input.current.talk = 0;
              settle();
            }
          }}
          onPointerLeave={() => {
            input.current.seen = 0;
            input.current.talk = 0;
            settle();
          }}
        >
          <svg className="iso-svg" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label="Banco de captura" focusable="false">
            <CaptureDrawing
              visual={REST_VISUAL}
              bind={{
                onGlass: () => {
                  mark();
                  input.current.seen = 1;
                  settle();
                },
                onTalkStart: () => {
                  mark();
                  input.current.talk = 1;
                  input.current.said = true;
                  input.current.seen = 1;
                  settle();
                },
                onTalkEnd: () => {
                  input.current.talk = 0;
                  settle();
                },
                onBolt: () => {
                  mark();
                  input.current.arm = input.current.arm > 0.5 ? 0 : 1;
                  settle();
                },
              }}
            />
          </svg>
        </div>
      </Plate>
    </div>
  );
}
