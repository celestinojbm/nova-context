import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerToolbarAction } from "./toolbar";

describe("registerToolbarAction", () => {
  let click: (tab: { windowId: number }) => void;
  const setPanelBehavior = vi.fn(async () => {});
  const open = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("chrome", {
      sidePanel: { setPanelBehavior, open },
      action: { onClicked: { addListener: (fn: typeof click) => (click = fn) } },
    });
    registerToolbarAction();
  });

  afterEach(() => vi.unstubAllGlobals());

  // openPanelOnActionClick swallows the click, so activeTab is never granted
  // and the extension cannot capture anything (crbug.com/40916430).
  it("turns off the persisted open-on-click behavior", () => {
    expect(setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: false });
  });

  it("opens the panel synchronously from the click, keeping the user gesture", () => {
    click({ windowId: 7 });
    expect(open).toHaveBeenCalledWith({ windowId: 7 });
  });
});
