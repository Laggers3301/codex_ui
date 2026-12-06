// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerRunNotice, stallSilentMinutes } from "./stallContinue";
import { readTurnProgress, type TurnProgress } from "./turnProgress";

const progress = (overrides: Partial<TurnProgress> = {}): TurnProgress => ({ threadId: "a", turnId: "t", state: "no_progress", silentForMs: 150_000, phase: "running", ...overrides });

describe("stallSilentMinutes", () => {
  it("offers the continuation after two silent minutes without a running tool", () => {
    const now = 1_000_000;
    expect(stallSilentMinutes(progress(), false, now - 150_000, now)).toBe(2);
    expect(stallSilentMinutes(progress(), false, now - 119_000, now)).toBeNull();
    expect(stallSilentMinutes(progress({ phase: "tool_running" }), false, now - 600_000, now)).toBeNull();
    expect(stallSilentMinutes(progress(), true, now - 600_000, now)).toBeNull();
    expect(stallSilentMinutes(progress({ state: "waiting_approval" }), false, now - 600_000, now)).toBeNull();
    expect(stallSilentMinutes(progress({ state: "upstream_retry" }), false, now - 600_000, now)).toBeNull();
    expect(stallSilentMinutes(undefined, false, 0, now)).toBeNull();
  });

  it("keeps the watchdog phase from the server message", () => {
    expect(readTurnProgress({ threadId: "a", turnId: "t", state: "no_progress", silentForMs: 1, phase: "tool_running" })?.phase).toBe("tool_running");
    expect(readTurnProgress({ threadId: "a", turnId: "t", state: "no_progress" })).not.toHaveProperty("phase");
  });
});

describe("ComposerRunNotice", () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it("shows the silence and the button, counts on between server messages and calls back", () => {
    const onContinue = vi.fn();
    act(() => root.render(createElement(ComposerRunNotice, { progress: progress({ silentForMs: 130_000 }), toolRunning: false, pending: false, onContinue })));
    expect(host.textContent).toContain("已静默 2 分钟");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(host.textContent).toContain("已静默 3 分钟");
    act(() => host.querySelector<HTMLButtonElement>(".composerStallContinue")!.click());
    expect(onContinue).toHaveBeenCalledOnce();
    act(() => root.render(createElement(ComposerRunNotice, { progress: progress({ silentForMs: 130_000 }), toolRunning: false, pending: true, onContinue })));
    expect(host.querySelector<HTMLButtonElement>(".composerStallContinue")!.disabled).toBe(true);
    expect(host.textContent).toContain("正在中断…");
  });

  it("falls back to the plain progress text while a tool runs", () => {
    act(() => root.render(createElement(ComposerRunNotice, { progress: progress({ silentForMs: 300_000 }), toolRunning: true, pending: false, onContinue: () => undefined })));
    expect(host.querySelector(".composerStallContinue")).toBeNull();
    expect(host.textContent).toContain("没有新输出，正在核对运行状态");
  });
});
