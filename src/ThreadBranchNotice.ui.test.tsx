// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ThreadBranchNotice } from "./ThreadBranchNotice";

it("opens the existing branch and remembers a dismissed warning after reopening", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div");
  const root = createRoot(node);
  const onOpen = vi.fn();
  const target = { threadId: "new-branch", account: "260831" };
  let dismissed = false;
  vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => {
    if (init?.method === "POST") dismissed = true;
    return { ok: true, json: async () => ({ data: dismissed ? null : target }) };
  }));
  const view = <ThreadBranchNotice projectId="project" sourceThreadId="original" onOpen={onOpen} />;
  try {
    await act(async () => root.render(view));
    expect(node.querySelector(".errorBanner[role=alert]")?.textContent).toContain("0831");
    await act(async () => node.querySelector<HTMLButtonElement>('button[aria-label="关闭迁移提示"]')!.click());
    expect(onOpen).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await act(async () => root.render(view));
    expect(node.querySelector('[role="alert"]')).toBeNull();

    dismissed = false;
    await act(async () => root.render(null));
    await act(async () => root.render(view));
    await act(async () => node.querySelector<HTMLButtonElement>("button.providerErrorModel")!.click());
    expect(onOpen).toHaveBeenCalledWith("new-branch", "project");
    expect(dismissed).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
