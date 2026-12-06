// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { useMobileComposerControls } from "./useMobileComposerControls";

it("focuses the mobile editor synchronously on one wrapper or capsule-padding click, not controls or desktop", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let mobile = true;
  vi.stubGlobal("matchMedia", () => ({ matches: mobile }));
  const element = document.createElement("div"), mount = document.createElement("div");
  element.innerHTML = '<div class="composerBody"><div class="composerRichEditor"><div class="composerRichInput" contenteditable="true" tabindex="0">保留草稿</div><span class="composerPredictionGhost">预测不采纳</span></div><button>+</button></div>';
  element.getBoundingClientRect = () => ({ height: 52 } as DOMRect);
  document.body.append(element, mount);
  const root = createRoot(mount), editor = element.querySelector<HTMLElement>(".composerRichInput")!;
  const focus = vi.spyOn(editor, "focus");
  function Fixture() { useMobileComposerControls(element); return null; }
  try {
    await act(async () => root.render(<Fixture />));
    element.querySelector<HTMLElement>(".composerPredictionGhost")!.click();
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(document.activeElement).toBe(editor);
    expect(editor.textContent).toBe("保留草稿");
    editor.blur(); focus.mockClear();
    element.querySelector<HTMLElement>(".composerBody")!.click();
    expect(document.activeElement).toBe(editor);
    editor.blur(); focus.mockClear();
    element.querySelector("button")!.click(); expect(focus).not.toHaveBeenCalled();
    mobile = false; element.querySelector<HTMLElement>(".composerRichEditor")!.click();
    expect(focus).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    mobile = true; element.querySelector<HTMLElement>(".composerRichEditor")!.click();
    expect(focus).not.toHaveBeenCalled();
  } finally {
    if (mount.childNodes.length) await act(async () => root.unmount());
    element.remove(); mount.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});

it("holds mobile controls across keyboard blur, releases and cleans up without touching desktop", async () => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let mobile = true;
  vi.stubGlobal("matchMedia", () => ({ matches: mobile }));
  const element = document.createElement("div"), mount = document.createElement("div");
  const bounds = vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ height: 90 } as DOMRect);
  element.innerHTML = '<div class="composerTools"><button>Model</button></div><div contenteditable="true"></div>';
  document.body.append(element, mount); const root = createRoot(mount);
  function Fixture() { useMobileComposerControls(element); return null; }
  try {
    await act(async () => root.render(<Fixture />));
    const button = element.querySelector("button")!;
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileControlInteraction).toBe("true");
    window.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(349); expect(element.dataset.mobileControlInteraction).toBe("true");
    vi.advanceTimersByTime(1); expect(element.dataset.mobileControlInteraction).toBeUndefined();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    window.dispatchEvent(new Event("pointercancel"));
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    element.dataset.mobileIdle = "true"; bounds.mockReturnValue({ height: 52 } as DOMRect);
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    window.dispatchEvent(new Event("pointerup"));
    expect(vi.getTimerCount()).toBe(0);
    element.dataset.mobileIdle = "false";
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    bounds.mockReturnValue({ height: 90 } as DOMRect);
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileControlInteraction).toBe("true");
    window.dispatchEvent(new Event("pointercancel"));
    mobile = false; button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    mobile = true; button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    vi.advanceTimersByTime(1600); expect(element.dataset.mobileControlInteraction).toBeUndefined();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await act(async () => root.unmount());
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    if (mount.childNodes.length) await act(async () => root.unmount());
    bounds.mockRestore(); element.remove(); mount.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
  }
});

it("keeps inline activity readable after keyboard blur and releases it on outside interaction", async () => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const element = document.createElement("div"), mount = document.createElement("div");
  element.innerHTML = '<div class="composerThreadActivity"><button>子代理记录</button></div>';
  element.getBoundingClientRect = () => ({ height: 100 } as DOMRect);
  document.body.append(element, mount); const root = createRoot(mount);
  function Fixture() { useMobileComposerControls(element); return null; }
  try {
    await act(async () => root.render(<Fixture />));
    const button = element.querySelector("button")!;
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    window.dispatchEvent(new Event("pointerup"));
    button.click();vi.advanceTimersByTime(500);
    expect(element.dataset.mobileControlInteraction).toBeUndefined();
    expect(element.dataset.mobileDetailOpen).toBe("true");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(element.dataset.mobileDetailOpen).toBeUndefined();
    button.click(); expect(element.dataset.mobileDetailOpen).toBe("true");
    document.body.dispatchEvent(new Event("focusin", { bubbles: true }));
    expect(element.dataset.mobileDetailOpen).toBeUndefined();
    await act(async () => root.unmount());expect(vi.getTimerCount()).toBe(0);
  } finally { if(mount.childNodes.length)await act(async()=>root.unmount());element.remove();mount.remove();vi.useRealTimers();vi.unstubAllGlobals(); }
});

it("mirrors focus, open menus and folded extras of the composer as attributes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const element = document.createElement("div"), mount = document.createElement("div"), outside = document.createElement("button");
  element.innerHTML = '<div class="composerBody"><div class="composerRichEditor"><div class="composerRichInput" contenteditable="true" tabindex="0"></div></div><div class="composerTools"><button>Model</button></div></div><input class="queuedEditInput">';
  document.body.append(element, mount, outside);
  const root = createRoot(mount), settle = () => new Promise(resolve => setTimeout(resolve, 0));
  function Fixture() { useMobileComposerControls(element); return null; }
  try {
    await act(async () => root.render(<Fixture />));
    expect(element.dataset.mobileFocusInside).toBeUndefined();
    element.querySelector<HTMLElement>(".composerRichInput")!.focus(); await settle();
    expect(element.dataset.mobileFocusInside).toBe("true");
    element.querySelector<HTMLElement>(".queuedEditInput")!.focus(); await settle();
    expect(element.dataset.mobileFocusInside).toBe("true");
    outside.focus(); await settle();
    expect(element.dataset.mobileFocusInside).toBeUndefined();
    const select = document.createElement("div"); select.className = "polishedSelect";
    element.querySelector(".composerTools")!.append(select); await settle();
    expect(element.dataset.mobileOverlayOpen).toBeUndefined();
    select.classList.add("open"); await settle();
    expect(element.dataset.mobileOverlayOpen).toBe("true");
    select.classList.remove("open"); await settle();
    expect(element.dataset.mobileOverlayOpen).toBeUndefined();
    const popover = document.createElement("aside"); popover.className = "threadStatusPopover";
    element.prepend(popover); await settle();
    expect(element.dataset.mobileOverlayOpen).toBe("true");
    popover.remove(); await settle();
    const strip = document.createElement("div"); strip.className = "queuedSubmissionStrip";
    element.append(strip); await settle();
    expect(element.dataset.mobileFoldedExtras).toBe("true");
    strip.remove(); await settle();
    expect(element.dataset.mobileFoldedExtras).toBeUndefined();
    element.append(strip); await settle();
    await act(async () => root.unmount());
    expect(element.dataset.mobileFoldedExtras).toBeUndefined();
    element.querySelector<HTMLElement>(".composerRichInput")!.focus(); await settle();
    expect(element.dataset.mobileFocusInside).toBeUndefined();
  } finally {
    if (mount.childNodes.length) await act(async () => root.unmount());
    element.remove(); mount.remove(); outside.remove(); vi.unstubAllGlobals();
  }
});

it("keeps :has() out of the idle phone capsule rules", () => {
  // Any :has() there made Chromium restyle the whole conversation on each streamed insertion.
  const css = readFileSync("src/composerLiquidGlass.css", "utf8");
  const idleRules = css.split("\n").filter(line => line.includes("[data-mobile-idle]"));
  expect(idleRules.length).toBeGreaterThanOrEqual(12);
  expect(idleRules.filter(line => line.includes(":has("))).toEqual([]);
  expect(css).toContain(":not([data-mobile-focus-inside])");
  expect(css).toContain(":not([data-mobile-overlay-open])");
  expect(css).toContain("[data-mobile-folded-extras]");
});
