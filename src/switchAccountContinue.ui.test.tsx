// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BranchTargetDialog } from "./BranchTargetDialog";
import { UpstreamRetryNotice } from "./UpstreamRetryNotice";
import type { CodexAccountPool, ModelProfile } from "./types";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const capacity = "模型请求遇到OpenAI 服务端返回「模型容量不足」(Selected model is at capacity)，Codex 将在约 3 分钟后自动重试（第 1/5 次）。";

it("offers 换号继续 only for capacity retries", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stack = document.createElement("div"); stack.className = "threadNoticeStack"; document.body.append(stack);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const onSwitchAccount = vi.fn();
  try {
    await act(async () => root.render(<UpstreamRetryNotice onSwitchAccount={onSwitchAccount} progress={{ threadId: "t", turnId: "u", state: "upstream_retry", silentForMs: 0, message: capacity }} />));
    const button = Array.from(stack.querySelectorAll("button")).find((item) => item.textContent === "换号继续");
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(onSwitchAccount).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<UpstreamRetryNotice onSwitchAccount={onSwitchAccount} progress={{ threadId: "t", turnId: "u", state: "stream_retrying", silentForMs: 0 }} />));
    expect(stack.textContent).not.toContain("换号继续");
  } finally {
    await act(async () => root.unmount());
  }
});

it("opens the branch dialog with the alternate account and its GPT model preselected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pool = { accounts: [{ id: "a", label: "Account A", kind: "codex-account" }, { id: "b", label: "Account B", kind: "codex-account" }] } as CodexAccountPool;
  const profiles = [{ model: "gpt-fixture", id: "g", label: "GPT", effort: "medium", availability: "ready" }] as ModelProfile[];
  const onConfirm = vi.fn(async () => true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<BranchTargetDialog sourceModel="gpt-fixture" pool={pool} profiles={profiles} initialDestination="b" title="换号继续" note="当前账号遇到模型容量不足。"
      onClose={() => {}} onConfirm={onConfirm} />));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("h2")?.textContent).toBe("换号继续");
    expect(dialog.textContent).toContain("当前账号遇到模型容量不足。");
    const triggers = Array.from(dialog.querySelectorAll(".branchChoiceTrigger")).map((item) => item.textContent);
    expect(triggers[0]).toBe("Account B");
    expect(dialog.textContent).toContain("目标模型");
    await act(async () => Array.from(dialog.querySelectorAll("button")).find((item) => item.textContent === "创建并打开")!.click());
    expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ targetAccountId: "b", model: "gpt-fixture" }));
  } finally {
    await act(async () => root.unmount());
  }
});
