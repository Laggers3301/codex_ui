// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { documentTitle, useDocumentTitle } from "./useDocumentTitle";

const setVisibility = (state: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};
afterEach(() => { vi.unstubAllGlobals(); setVisibility("visible"); });

it("titles the tab with the conversation and its run state", () => {
  expect(documentTitle("接口重构", "idle")).toBe("接口重构 · Codex");
  expect(documentTitle("接口重构", "running")).toBe("● 接口重构 · Codex");
  expect(documentTitle("接口重构", "done")).toBe("✓ 接口重构 · Codex");
  expect(documentTitle(null, "idle")).toBe("新对话 · Codex");
});

it("marks a run that finished while the page was hidden until the page is seen again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  function Title({ running, scope }: { running: boolean; scope: string }) { useDocumentTitle("接口重构", running, scope); return null; }
  try {
    await act(async () => root.render(<Title running scope="t1" />));
    expect(document.title).toBe("● 接口重构 · Codex");
    setVisibility("hidden");
    await act(async () => root.render(<Title running={false} scope="t1" />));
    expect(document.title).toBe("✓ 接口重构 · Codex");
    await act(async () => setVisibility("visible"));
    expect(document.title).toBe("接口重构 · Codex");
    // Finishing while visible, or switching conversations, never leaves a mark.
    await act(async () => root.render(<Title running scope="t1" />));
    await act(async () => root.render(<Title running={false} scope="t1" />));
    expect(document.title).toBe("接口重构 · Codex");
    await act(async () => root.render(<Title running scope="t1" />));
    setVisibility("hidden");
    await act(async () => root.render(<Title running={false} scope="t2" />));
    expect(document.title).toBe("接口重构 · Codex");
  } finally { await act(async () => root.unmount()); node.remove(); }
});
