"use client";

import type { ComponentProps } from "react";
import { useFormStatus } from "react-dom";

/**
 * The button that sends a form. It answers the press at once and, until the
 * server does, lets the same thing be sent only once: a second click on
 * "Approve" would come back as an error about something already done. It keeps
 * the focus, which `disabled` would throw away.
 */
export function SubmitButton({ onClick, ...props }: Omit<ComponentProps<"button">, "type">) {
  const { pending } = useFormStatus();
  return (
    <button
      {...props}
      type="submit"
      aria-disabled={pending || undefined}
      aria-busy={pending || undefined}
      onClick={(event) => {
        if (pending) event.preventDefault();
        else onClick?.(event);
      }}
    />
  );
}
