import { registerToolbarAction } from "../utils/toolbar.js";

export default defineBackground(() => {
  // Clicking the toolbar action opens the side panel — the single M0
  // invocation method. Keyboard shortcut and other invocations come later.
  registerToolbarAction();
});
