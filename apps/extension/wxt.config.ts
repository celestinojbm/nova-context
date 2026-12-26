import { defineConfig } from "wxt";
import { CAPTURE_COMMAND } from "./utils/capture-shortcut.js";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  manifest: {
    name: "Nova Context",
    description:
      "Capture what you're looking at, say why it matters, and Nova keeps the context.",
    // Minimal permission set per docs/BUILD_PLAN.md §8: host access comes
    // per-invocation through activeTab — deliberately NOT <all_urls>.
    permissions: ["activeTab", "scripting", "storage", "sidePanel"],
    // chrome.sidePanel.open(), which the shortcut needs, exists since 116.
    minimum_chrome_version: "116",
    // "commands" asks for no permission. Users can remap or remove the key at
    // chrome://extensions/shortcuts. Chrome silently leaves a key it uses itself
    // unassigned (Alt+Shift+N and Alt+Shift+C are, checked on 159): before
    // changing the default, check it in a real browser.
    commands: {
      [CAPTURE_COMMAND]: {
        suggested_key: { default: "Alt+Shift+S" },
        description: "Capture this page with Nova",
      },
    },
    action: {
      default_title: "Open Nova Context",
    },
  },
});
