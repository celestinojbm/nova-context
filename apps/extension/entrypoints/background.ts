import { registerCaptureShortcut } from "../utils/capture-shortcut.js";
import { registerToolbarAction } from "../utils/toolbar.js";

export default defineBackground(() => {
  // Two ways to invoke Nova: the toolbar action opens the side panel, and the
  // keyboard shortcut opens it and captures the page. Both grant activeTab.
  registerToolbarAction();
  registerCaptureShortcut();
});
