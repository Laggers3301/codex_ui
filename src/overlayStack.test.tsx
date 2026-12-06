// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasOpenOverlay, openOverlayCount, pushOverlay } from "./overlayStack";
import { usePopoverEscape } from "./usePopoverEscape";

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });
const key = (init: KeyboardEventInit & { keyCode?: number }) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: init.keyCode });
  return event;
};

describe("overlay stack", () => {
  it("closes only the newest overlay per Escape and keeps Escape from the stop-turn shortcut", () => {
    const stop = vi.fn();
    const onWindow = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    window.addEventListener("keydown", onWindow);
    const first = vi.fn(), second = vi.fn();
    const popFirst = pushOverlay(first), popSecond = pushOverlay(second);
    try {
      expect(openOverlayCount()).toBe(2);
      document.body.dispatchEvent(key({ key: "Escape" }));
      expect(second).toHaveBeenCalledOnce(); expect(first).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
      popSecond();
      document.body.dispatchEvent(key({ key: "Escape" }));
      expect(first).toHaveBeenCalledOnce(); expect(stop).not.toHaveBeenCalled();
      document.body.dispatchEvent(key({ key: "Escape", keyCode: 229 }));
      expect(first).toHaveBeenCalledOnce();
      popFirst();
      expect(hasOpenOverlay()).toBe(false);
      document.body.dispatchEvent(key({ key: "Escape" }));
      expect(stop).toHaveBeenCalledTimes(2);
    } finally { popFirst(); popSecond(); window.removeEventListener("keydown", onWindow); }
  });

  it("treats modal dialogs and the legacy plus menu as open overlays", () => {
    expect(hasOpenOverlay()).toBe(false);
    document.body.innerHTML = '<div id="v2PlusMenu" hidden></div><section aria-modal="true" aria-hidden="true"></section>';
    expect(hasOpenOverlay()).toBe(false);
    document.getElementById("v2PlusMenu")!.hidden = false;
    expect(hasOpenOverlay()).toBe(true);
    document.body.innerHTML = '<section role="dialog" aria-modal="true"></section>';
    expect(hasOpenOverlay()).toBe(true);
  });

  it("registers usePopoverEscape popovers in open order", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    const calls: string[] = [];
    function Pop({ name, open }: { name: string; open: boolean }) { usePopoverEscape(open, () => calls.push(name)); return null; }
    try {
      await act(async () => root.render(<><Pop name="quota" open /><Pop name="status" open={false} /></>));
      await act(async () => root.render(<><Pop name="quota" open /><Pop name="status" open /></>));
      document.body.dispatchEvent(key({ key: "Escape" }));
      expect(calls).toEqual(["status"]);
    } finally { await act(async () => root.unmount()); container.remove(); }
    expect(openOverlayCount()).toBe(0);
  });
});
