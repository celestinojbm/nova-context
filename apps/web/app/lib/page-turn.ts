/**
 * Between the timeline and a moment, its screenshot is the same picture: it grows
 * from the card and goes back to it. The browser asks for the names before the
 * first frame of each page, earlier than React wakes up, so this runs inline.
 * Only the picture that travels gets a name, and only while it travels.
 */
function pageTurn() {
  type Turn = Event & {
    viewTransition: { finished: Promise<unknown> } | null;
    activation?: { entry: { url: string | null }; from: { url: string | null } | null };
  };
  const momentIn = (url?: string | null) =>
    url ? (/^\/moments\/([0-9a-f-]+)$/.exec(new URL(url).pathname)?.[1] ?? null) : null;

  function name(turn: Turn, other?: string | null) {
    if (!turn.viewTransition) return;
    const there = momentIn(other);
    const picture = momentIn(location.href)
      ? document.querySelector<HTMLElement>(".moment-detail-shot")
      : there && document.querySelector<HTMLElement>(`[data-moment="${there}"] img`);
    if (!picture) return;
    picture.style.viewTransitionName = "moment-shot";
    const forget = () => {
      picture.style.viewTransitionName = "";
    };
    turn.viewTransition.finished.then(forget, forget);
  }

  addEventListener("pageswap", (event) => name(event as Turn, (event as Turn).activation?.entry.url));
  addEventListener("pagereveal", (event) =>
    name(event as Turn, (window as { navigation?: Turn }).navigation?.activation?.from?.url),
  );
}

export const PAGE_TURN = `(${pageTurn.toString()})()`;
