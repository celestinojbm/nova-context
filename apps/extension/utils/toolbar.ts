/**
 * The toolbar click is what grants `activeTab`, the extension's only access
 * to a page. With `openPanelOnActionClick` Chrome opens the panel but never
 * counts the click as an invocation (crbug.com/40916430), so every capture
 * fails with "Cannot access contents of the page". The panel is therefore
 * opened from `action.onClicked`.
 */
export function registerToolbarAction(): void {
  // Panel behavior is persisted by Chrome: installs that ran the old code
  // keep `true` until it is explicitly turned off.
  void chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: false })
    .catch((err) => console.error("sidePanel behavior failed", err));
  chrome.action.onClicked.addListener((tab) => {
    // No await before open(): it would drop the user gesture Chrome requires.
    void chrome.sidePanel
      .open({ windowId: tab.windowId })
      .catch((err) => console.error("sidePanel open failed", err));
  });
}
