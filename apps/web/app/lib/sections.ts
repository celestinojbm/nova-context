/** The section of the menu a page belongs to. A moment opens from the timeline. */
export function sectionOf(path: string): string {
  const first = `/${path.split("/")[1] ?? ""}`;
  return first === "/moments" ? "/" : first;
}
