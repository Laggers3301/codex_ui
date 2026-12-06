// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listSubagentThreads = vi.fn();
vi.mock("./api", () => ({ listSubagentThreads: (...args: unknown[]) => listSubagentThreads(...args) }));
const { useSubagentDirectory, subagentPollIdleMs, subagentPollRunningMs } = await import("./subagentDirectory");

let host: HTMLDivElement, root: Root, hidden = false;
const running = { data: [{ id: "c1", name: "child", state: "running" }], page: { total: 1, activeCount: 1, historyCount: 0, hasMore: false } };
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };
function Probe({ parentRunning }: { parentRunning: boolean }) {
  useSubagentDirectory("alice", "p1", "t1", true, parentRunning);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  listSubagentThreads.mockReset();
  listSubagentThreads.mockResolvedValue(running);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

it("polls every 5 s while the parent runs, pauses while hidden and reads again when shown", async () => {
  act(() => root.render(createElement(Probe, { parentRunning: true })));
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(subagentPollRunningMs); });
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(2);
  hidden = true;
  await act(async () => { vi.advanceTimersByTime(10 * subagentPollRunningMs); });
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(2);
  hidden = false;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(3);
});

it("slows to 15 s for children still marked running after the parent turn ended", async () => {
  act(() => root.render(createElement(Probe, { parentRunning: false })));
  await flush();
  await act(async () => { vi.advanceTimersByTime(subagentPollIdleMs - 1); });
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(1); });
  await flush();
  expect(listSubagentThreads).toHaveBeenCalledTimes(2);
});
