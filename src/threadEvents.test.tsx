// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announceFeishuActivity, announceTurnCompleted, isFeishuTool } from "./threadEvents";

vi.stubGlobal("localStorage", { getItem: () => "alice", setItem: () => undefined, removeItem: () => undefined });
const { useFeishuAttention, feishuAttentionIdleMs } = await import("./useFeishuAttention");
const { useThreadSchedules, scheduleWatchMs } = await import("./threadSchedules");

let host: HTMLDivElement, root: Root;
let fetcher: ReturnType<typeof vi.fn>;
let schedules: unknown[] = [];
const calls = (path: string) => fetcher.mock.calls.filter(call => String(call[0]).includes(path)).length;
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  schedules = [];
  fetcher = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => String(url).includes("/schedules") ? { data: schedules } : { proposals: [{ id: "p1", threadId: "t1", status: "pending" }] }
  }));
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("Feishu attention", () => {
  const onOpen = vi.fn();
  function Probe({ threadId }: { threadId: string }) {
    const count = useFeishuAttention("alice", threadId, onOpen);
    return createElement("span", null, String(count));
  }

  it("reads on open, after Feishu activity in this thread and every 15 minutes, never on a short timer", async () => {
    act(() => root.render(createElement(Probe, { threadId: "t1" })));
    await flush();
    expect(calls("/api/feishu/proposals")).toBe(1);
    expect(host.textContent).toBe("1");
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(calls("/api/feishu/proposals")).toBe(1);

    act(() => { announceFeishuActivity("t1"); announceFeishuActivity("t1"); announceFeishuActivity("other-thread"); });
    await act(async () => { vi.advanceTimersByTime(1_499); });
    expect(calls("/api/feishu/proposals")).toBe(1);
    await act(async () => { vi.advanceTimersByTime(1); });
    await flush();
    expect(calls("/api/feishu/proposals")).toBe(2);

    act(() => announceFeishuActivity(null)); // a proposal handled in the panel
    await act(async () => { vi.advanceTimersByTime(1_500); });
    await flush();
    expect(calls("/api/feishu/proposals")).toBe(3);

    await act(async () => { vi.advanceTimersByTime(feishuAttentionIdleMs); });
    await flush();
    expect(calls("/api/feishu/proposals")).toBe(4);
  });

  it("recognises Feishu tool events", () => {
    expect(isFeishuTool({ tool: "mcp__feishu_office__create_doc" })).toBe(true);
    expect(isFeishuTool({ server: "codex_feishu", name: "send" })).toBe(true);
    expect(isFeishuTool({ tool: "commandExecution", input: "feishu_office" })).toBe(false);
  });
});

describe("thread schedules", () => {
  let controller: ReturnType<typeof useThreadSchedules> | null = null;
  function Probe() {
    controller = useThreadSchedules("p1", "t1");
    return null;
  }

  it("does not poll a thread without enabled schedules, and reads again when a turn ends", async () => {
    act(() => root.render(createElement(Probe)));
    await flush();
    expect(calls("/schedules")).toBe(1);
    await act(async () => { vi.advanceTimersByTime(10 * scheduleWatchMs); });
    expect(calls("/schedules")).toBe(1);
    act(() => announceTurnCompleted("other-thread"));
    await flush();
    expect(calls("/schedules")).toBe(1);
    act(() => announceTurnCompleted("t1"));
    await flush();
    expect(calls("/schedules")).toBe(2);
  });

  it("polls every minute while a schedule is enabled or the schedules window is open", async () => {
    schedules = [{ id: "s1", title: "x", prompt: "y", enabled: true, schedule: { kind: "daily", time: "09:00", timezone: "UTC" } }];
    act(() => root.render(createElement(Probe)));
    await flush();
    await act(async () => { vi.advanceTimersByTime(3 * scheduleWatchMs); });
    await flush();
    expect(calls("/schedules")).toBe(4);

    schedules = [];
    await act(async () => { vi.advanceTimersByTime(scheduleWatchMs); });
    await flush();
    const settled = calls("/schedules");
    await act(async () => { vi.advanceTimersByTime(3 * scheduleWatchMs); });
    expect(calls("/schedules")).toBe(settled);

    let unwatch = () => {};
    act(() => { unwatch = controller!.watch(); });
    await act(async () => { vi.advanceTimersByTime(2 * scheduleWatchMs); });
    await flush();
    expect(calls("/schedules")).toBe(settled + 2);
    act(() => unwatch());
    await act(async () => { vi.advanceTimersByTime(3 * scheduleWatchMs); });
    expect(calls("/schedules")).toBe(settled + 2);
  });
});
