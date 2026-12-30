/**
 * What to say when a change did not go through. `failed` travels in the
 * address as the API's status (0 = it did not answer); anything else is not
 * ours and says nothing.
 */
export function failureText(failed: string | null): string | null {
  if (!failed || !/^(0|[45]\d\d)$/.test(failed)) return null;
  if (failed === "0") {
    return "Nova did not answer. Check whether the change went through before trying again.";
  }
  if (failed === "409") {
    return "Nova did not make that change: it may have been decided already. Check below before trying again.";
  }
  return `Nova could not make that change (error ${failed}). Try again.`;
}
