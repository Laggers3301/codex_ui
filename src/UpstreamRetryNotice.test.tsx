// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { UpstreamRetryNotice, upstreamRetryDismissKey } from "./UpstreamRetryNotice";
import type { TurnProgress } from "./turnProgress";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); });

const retry = (message: string, state = "upstream_retry", turnId = "turn-1"): TurnProgress => ({ threadId: "thread-1", turnId, state, silentForMs: 0, message });

it("keys dismissal by turn and state only", () => {
  expect(upstreamRetryDismissKey(retry("约 5 分钟后重试"))).toBe(upstreamRetryDismissKey(retry("约 4 分钟后重试")));
  expect(upstreamRetryDismissKey(retry("x"))).not.toBe(upstreamRetryDismissKey(retry("x", "stream_retrying")));
  expect(upstreamRetryDismissKey(retry("x"))).not.toBe(upstreamRetryDismissKey(retry("x", "upstream_retry", "turn-2")));
});

it("keeps a dismissed fast-retry notice from hiding the long-wait notice that follows it", () => {
  const fast = { ...retry("上游容量不足，正在快速重试（第 1/4 次）"), fastRetry: { attempt: 1, maxAttempts: 4 } };
  expect(upstreamRetryDismissKey(fast)).toBe(upstreamRetryDismissKey({ ...fast, fastRetry: { attempt: 3, maxAttempts: 4 } }));
  expect(upstreamRetryDismissKey(fast)).not.toBe(upstreamRetryDismissKey(retry("约 6 分钟后自动重试")));
});

it("offers 换号继续 only once the fast retry has given up", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stack = document.createElement("div"); stack.className = "threadNoticeStack"; document.body.append(stack);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const switchAccount = vi.fn();
  try {
    await act(async () => root.render(<UpstreamRetryNotice progress={{ ...retry("上游容量不足，正在快速重试（第 4/4 次）。"), fastRetry: { attempt: 4, maxAttempts: 4 } }} onSwitchAccount={switchAccount} />));
    expect(stack.textContent).toContain("正在快速重试（第 4/4 次）");
    expect(stack.textContent).not.toContain("换号继续");
    await act(async () => root.render(<UpstreamRetryNotice progress={retry("模型请求遇到OpenAI 服务端返回「模型容量不足」(Selected model is at capacity)，Codex 将在约 6 分钟后自动重试（第 2/5 次）。")} onSwitchAccount={switchAccount} />));
    expect(stack.textContent).toContain("约 6 分钟后自动重试");
    expect(stack.textContent).toContain("换号继续");
  } finally {
    await act(async () => root.unmount());
  }
});

it("stays dismissed when the retry text changes, but returns for a new state", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const stack = document.createElement("div"); stack.className = "threadNoticeStack"; document.body.append(stack);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<UpstreamRetryNotice progress={retry("模型繁忙，约 5 分钟后重试")} />));
    expect(stack.textContent).toContain("约 5 分钟后重试");
    await act(async () => stack.querySelector<HTMLButtonElement>('[aria-label="关闭模型服务提示"]')!.click());
    expect(stack.textContent).toBe("");
    await act(async () => root.render(<UpstreamRetryNotice progress={retry("模型繁忙，约 4 分钟后重试")} />));
    expect(stack.textContent).toBe("");
    await act(async () => root.render(<UpstreamRetryNotice progress={retry("连接中断", "stream_retrying")} />));
    expect(stack.textContent).toContain("连接中断");
  } finally {
    await act(async () => root.unmount());
  }
});
