// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useMobileViewport } from "./useMobileViewport";
import { MobileHeader } from "./MobileHeader";

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });

function viewport(height: number, offsetTop: number) {
  const target = new EventTarget() as EventTarget & { height: number; offsetTop: number };
  target.height = height; target.offsetTop = offsetTop;
  vi.stubGlobal("visualViewport", target);
  return target;
}

it("keeps the phone shell full height and lifts the composer above browser chrome", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerHeight", 844);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  const scrollTo = vi.fn(); vi.stubGlobal("scrollTo", scrollTo); vi.stubGlobal("scrollY", 310);
  const shell = document.createElement("div");
  document.body.append(shell);
  const vv = viewport(844, 310);
  function Fixture() { useMobileViewport(shell, true); return null; }
  const host = document.createElement("div"), root = createRoot(host);
  await act(async () => root.render(<Fixture />));
  // A stale/overscrolled offset must not displace the full-height shell.
  expect(scrollTo).toHaveBeenCalledWith(0, 0);
  expect(shell.style.getPropertyValue("--mobile-ui-top")).toBe("0px");
  expect(shell.style.getPropertyValue("--mobile-ui-bottom")).toBe("0px");
  vv.height = 700;
  vv.dispatchEvent(new Event("resize"));
  expect(shell.style.getPropertyValue("--mobile-ui-height")).toBe("844px");
  expect(shell.style.getPropertyValue("--mobile-ui-bottom")).toBe("144px");
  await act(async () => root.unmount());
  expect(shell.style.getPropertyValue("--mobile-ui-top")).toBe("");
  expect(shell.style.getPropertyValue("--mobile-ui-bottom")).toBe("");
});

it("uses the full installed window and reserves bottom space only for the keyboard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerHeight", 762);
  vi.stubGlobal("innerWidth", 375);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" }));
  const vv = viewport(812, 0);
  const shell = document.createElement("div");
  const editor = document.createElement("textarea");
  Object.defineProperty(shell, "clientHeight", { value: 812 });
  shell.append(editor);
  document.body.append(shell);
  function Fixture() { useMobileViewport(shell, true); return null; }
  const root = createRoot(document.createElement("div"));
  const bottom = () => shell.style.getPropertyValue("--mobile-ui-bottom");
  await act(async () => root.render(<Fixture />));
  const documentRoot = document.documentElement;
  const sheetInset = () => documentRoot.style.getPropertyValue("--mobile-standalone-keyboard");
  expect(documentRoot.hasAttribute("data-mobile-standalone")).toBe(true);
  expect(sheetInset()).toBe("0px");
  expect(shell.style.getPropertyValue("--mobile-ui-height")).toBe("812px");
  expect(bottom()).toBe("0px");

  vv.height = 762;
  vv.dispatchEvent(new Event("resize"));
  editor.focus();
  expect(bottom()).toBe("0px");
  vv.height = 500;
  vv.offsetTop = 20;
  vv.dispatchEvent(new Event("resize"));
  expect(bottom()).toBe("292px");
  expect(sheetInset()).toBe("292px");
  expect(shell.hasAttribute("data-mobile-keyboard")).toBe(true);

  vv.height = 762;
  vv.offsetTop = 0;
  vv.dispatchEvent(new Event("resize"));
  expect(bottom()).toBe("0px");
  expect(shell.hasAttribute("data-mobile-keyboard")).toBe(false);
  expect(sheetInset()).toBe("0px");
  await act(async () => root.unmount());
  expect(documentRoot.hasAttribute("data-mobile-standalone")).toBe(false);
  expect(sheetInset()).toBe("");
});

it("reveals the compact control row from the title, and closes it on an outside tap", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const closed = vi.fn(), host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = (openRequest = 0) => root.render(<MobileHeader title="codex迭代" scope="u:t" sidebarOpen={false} workspaceOpen={false}
    onSidebar={() => {}} onWorkspace={() => {}} openRequest={openRequest} onOptionsClose={closed}
    controls={<div className="controls"><button type="button">lzc 2%</button></div>} />);
  await act(async () => render());
  const title = host.querySelector<HTMLButtonElement>(".mobileUiTitle")!, row = host.querySelector<HTMLElement>(".mobileUiHeaderOptions")!;
  expect(document.querySelector("dialog")).toBeNull();
  expect(row.hasAttribute("data-open")).toBe(false); expect(row.hasAttribute("inert")).toBe(true);
  closed.mockClear();
  await act(async () => title.click());
  expect(row.hasAttribute("data-open")).toBe(true); expect(title.getAttribute("aria-expanded")).toBe("true");
  // Taps inside the row keep it open; elsewhere close it and reset the popover.
  await act(async () => row.querySelector("button")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(row.hasAttribute("data-open")).toBe(true);
  await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  expect(row.hasAttribute("data-open")).toBe(false); expect(closed).toHaveBeenCalledOnce();
  // The "+" menu's usage entry opens the same row.
  await act(async () => render(1));
  expect(row.hasAttribute("data-open")).toBe(true);
  await act(async () => root.unmount());
});
