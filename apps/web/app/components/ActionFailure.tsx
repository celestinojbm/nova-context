"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { failureText } from "../lib/failure";

/**
 * A change that did not go through, said where it can be seen. The mark leaves
 * the address by itself, so reloading or sharing the page does not repeat it, and
 * the message goes with the next attempt.
 */
export function ActionFailure() {
  const router = useRouter();
  const failed = useSearchParams().get("failed");
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (failed === null) return;
    setMessage(failureText(failed));
    // The router remembers the address, so it has to be the one to change it, and
    // only once the change itself has settled: before, it would load the old one again.
    const settled = setTimeout(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("failed");
      router.replace(`${url.pathname}${url.search}`, { scroll: false });
    }, 300);
    return () => clearTimeout(settled);
  }, [failed, router]);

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
