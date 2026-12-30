"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { failureText } from "../lib/failure";

/**
 * A change that did not go through, said where it can be seen. The mark leaves
 * the address at once, so reloading or sharing the page does not repeat it, and
 * the message goes with the next attempt.
 */
export function ActionFailure() {
  const failed = useSearchParams().get("failed");
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (failed === null) return;
    setMessage(failureText(failed));
    const url = new URL(window.location.href);
    url.searchParams.delete("failed");
    window.history.replaceState(null, "", url);
  }, [failed]);

  useEffect(() => {
    const clear = () => setMessage(null);
    document.addEventListener("submit", clear);
    return () => document.removeEventListener("submit", clear);
  }, []);

  return message ? (
    <div className="error-banner" role="alert">
      {message}
    </div>
  ) : null;
}
