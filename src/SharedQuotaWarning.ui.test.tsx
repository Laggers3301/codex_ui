// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SharedQuotaWarning } from "./SharedQuotaWarning";

it("shows the quota warning only to its recipient and remembers dismissal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => root.render(<SharedQuotaWarning key="other" userId="other" />));
    expect(node.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root.render(<SharedQuotaWarning key="recipient" userId="lzc" />));
    expect(node.querySelector('.errorBanner[role="alert"]')?.textContent).toContain("请控制用量");
    await act(async () => node.querySelector<HTMLButtonElement>('button')!.click());
    expect(node.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root.render(<SharedQuotaWarning key="reopened" userId="lzc" />));
    expect(node.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
