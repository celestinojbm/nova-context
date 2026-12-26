import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

it("the background registers both the toolbar click and the capture shortcut", async () => {
  const onClicked = vi.fn();
  const onCommand = vi.fn();
  const setPanelBehavior = vi.fn(async () => {});
  vi.stubGlobal("defineBackground", (main: () => void) => main());
  vi.stubGlobal("chrome", {
    sidePanel: { setPanelBehavior },
    action: { onClicked: { addListener: onClicked } },
    commands: { onCommand: { addListener: onCommand } },
  });
  await import("../entrypoints/background");
  expect(onClicked).toHaveBeenCalledTimes(1);
  expect(onCommand).toHaveBeenCalledTimes(1);
  // `true` would open the panel without granting activeTab.
  expect(setPanelBehavior.mock.calls).toEqual([[{ openPanelOnActionClick: false }]]);
});
