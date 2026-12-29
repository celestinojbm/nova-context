"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Vuelve a pedir la página al servidor cada pocos segundos mientras está
 * montado, y al instante cuando la pestaña vuelve a estar visible. Lo usa el
 * checklist de primeros pasos: el usuario empareja y captura en OTRA pestaña,
 * y al volver quiere ver el paso marcado sin recargar a mano.
 *
 * `router.refresh()` conserva el estado de los componentes de cliente (el
 * código de emparejamiento ya generado no se pierde). No pide nada con la
 * pestaña oculta y se detiene solo pasado `maxMs`, para que una pestaña
 * olvidada no consulte la API indefinidamente.
 */
export function AutoRefresh({
  intervalMs = 5_000,
  maxMs = 20 * 60_000,
}: {
  intervalMs?: number;
  maxMs?: number;
}) {
  const router = useRouter();

  useEffect(() => {
    const startedAt = Date.now();
    const expired = () => Date.now() - startedAt > maxMs;

    const timer = window.setInterval(() => {
      if (expired()) {
        window.clearInterval(timer);
        return;
      }
      if (document.visibilityState === "visible") router.refresh();
    }, intervalMs);

    const onVisible = () => {
      if (document.visibilityState === "visible" && !expired()) router.refresh();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, intervalMs, maxMs]);

  return null;
}
