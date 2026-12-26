import { registerCaptureShortcut } from "../utils/capture-shortcut.js";

export default defineBackground(() => {
  // Two ways to invoke Nova: the toolbar action opens the side panel, and the
  // keyboard shortcut opens it and captures the page.
  void chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error("sidePanel behavior failed", err));
  registerCaptureShortcut();
});
