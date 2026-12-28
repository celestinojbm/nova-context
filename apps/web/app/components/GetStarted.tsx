import {
  ONBOARDING_TARGET_SECONDS,
  type OnboardingStatusResponse,
  type OnboardingStepId,
} from "@nova/schema";
import { PairExtension } from "../settings/PairExtension";
import { AutoRefresh } from "./AutoRefresh";

/**
 * Primeros pasos (ROADMAP Horizonte 2: «Onboarding that gets a stranger to
 * first capture in under 5 minutes»). Sustituye al timeline vacío hasta la
 * primera captura: dice qué paso toca, con el código de emparejamiento aquí
 * mismo en vez de en Settings, y se actualiza sola mientras el usuario
 * empareja y captura en otra pestaña. El estado viene de `GET /v1/onboarding`.
 */

const STEP_TITLES: Record<OnboardingStepId, string> = {
  create_account: "Create your account",
  connect_extension: "Connect the browser extension",
  first_capture: "Capture your first page",
};

function ConnectExtension({ apiUrl }: { apiUrl: string | null }) {
  return (
    <>
      <ol className="onboarding-substeps">
        <li>
          Unzip the Nova extension your operator sent you. In Chrome, open{" "}
          <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, click{" "}
          <strong>Load unpacked</strong> and choose the unzipped folder.
        </li>
        <li>
          Click the Nova icon in the toolbar to open the side panel, then read and accept the
          consent screen.
        </li>
        <li>
          {apiUrl ? (
            <>
              On the panel&apos;s Connect screen, open <strong>API URL</strong> and set it to{" "}
              <code className="onboarding-api-url">{apiUrl}</code>
            </>
          ) : (
            <>
              If your operator gave you an API URL, open <strong>API URL</strong> on the
              panel&apos;s Connect screen and enter it.
            </>
          )}
        </li>
        <li>Generate a pairing code and type it into that screen:</li>
      </ol>
      <PairExtension />
      <p className="muted">
        The extension gets its own revocable session and never sees your password. This step
        ticks itself a few seconds after you connect.
      </p>
    </>
  );
}

function FirstCapture() {
  return (
    <>
      <ol className="onboarding-substeps">
        <li>Open any normal web page in another tab.</li>
        <li>
          Press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> on that page, or open the Nova panel
          and click <strong>Capture this page</strong>.
        </li>
        <li>
          Say or type why it matters, then click <strong>Save moment</strong>. Nothing is stored
          until you do.
        </li>
      </ol>
      <p className="muted">Your capture shows up here a few seconds after you save it.</p>
    </>
  );
}

export function GetStarted({
  status,
  apiUrl,
}: {
  status: OnboardingStatusResponse;
  /** URL pública de la API para la extensión, o null si la web no la conoce. */
  apiUrl: string | null;
}) {
  const minutes = Math.round(ONBOARDING_TARGET_SECONDS / 60);
  return (
    <section className="get-started" aria-labelledby="get-started-title">
      <AutoRefresh />
      <h2 id="get-started-title">Get started</h2>
      <p className="muted">
        {status.steps.length} steps to your first capture, about {minutes} minutes. This page
        updates on its own as you go.
      </p>
      <ol className="onboarding-steps">
        {status.steps.map((step, index) => {
          const current = step.id === status.next_step;
          const state = step.done ? "done" : current ? "current" : "pending";
          return (
            <li
              key={step.id}
              className={`onboarding-step ${state}`}
              aria-current={current ? "step" : undefined}
            >
              <span className="onboarding-marker" aria-hidden="true">
                {step.done ? "✓" : index + 1}
              </span>
              <div className="onboarding-body">
                <p className="onboarding-title">
                  {STEP_TITLES[step.id]}
                  <span className="onboarding-state">
                    {step.done ? "Done" : current ? "Next" : "Not yet"}
                  </span>
                </p>
                {current && step.id === "connect_extension" && <ConnectExtension apiUrl={apiUrl} />}
                {current && step.id === "first_capture" && <FirstCapture />}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
