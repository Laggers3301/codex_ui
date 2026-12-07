import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { continueAfterPlannedRestart, plannedRestartFileName } from "./plannedRestartContinue.js";

let dir = "";
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "planned-restart-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const restarted = (turnId: string) => ({ threadId: "x", userId: "u", template: {}, job: null, cancelled: false,
  error: { code: "backend_restarted", message: "", originalMessage: "", retryable: false, at: "2026-12-07T02:30:00.000Z", source: "backend" },
  interruption: { turnId, source: "backend", unresolvedTools: [] } });

function store(states: Record<string, unknown>, owners: Record<string, string>) {
  return {
    getTurnRecoveryState: (id: string) => states[id] as never,
    getThreadOwner: (id: string) => (owners[id] ? { userId: owners[id] } : null)
  };
}

it("continues each interrupted thread once as its owner and consumes the request file", async () => {
  await fs.writeFile(path.join(dir, plannedRestartFileName), JSON.stringify({ threadIds: ["a", "b", "c", "d"], expiresAt: Date.now() + 60_000 }));
  const run = vi.fn(async (target: { threadId: string }) => {
    if (target.threadId === "b") throw Object.assign(new Error("有工具结果未确认"), { code: "recovery_not_ready" });
  });
  const outcomes = await continueAfterPlannedRestart({
    dataDir: dir, delayMs: 0, retryDelayMs: 0, run,
    store: store({ a: restarted("t-a"), b: restarted("t-b"), c: { threadId: "c", error: null } }, { a: "kyb", b: "qcf", c: "gyj" })
  });
  expect(outcomes).toEqual([
    { threadId: "a", outcome: "continued" },
    { threadId: "b", outcome: "recovery_not_ready", detail: "有工具结果未确认" },
    { threadId: "c", outcome: "not_interrupted" },
    { threadId: "d", outcome: "not_interrupted" }
  ]);
  expect(run).toHaveBeenCalledWith({ threadId: "a", userId: "kyb", turnId: "t-a", errorAt: "2026-12-07T02:30:00.000Z" });
  expect(run).toHaveBeenCalledTimes(2);
  await expect(fs.access(path.join(dir, plannedRestartFileName))).rejects.toThrow();
});

it("retries while the runtime is still starting, but not an owner-facing refusal", async () => {
  await fs.writeFile(path.join(dir, plannedRestartFileName), JSON.stringify({ threadIds: ["a"], expiresAt: Date.now() + 60_000 }));
  let calls = 0;
  const run = vi.fn(async () => { calls++; if (calls < 3) throw Object.assign(new Error("not connected"), { code: "runtime_not_connected" }); });
  const outcomes = await continueAfterPlannedRestart({ dataDir: dir, delayMs: 0, retryDelayMs: 0, run, store: store({ a: restarted("t-a") }, { a: "kyb" }) });
  expect(outcomes).toEqual([{ threadId: "a", outcome: "continued" }]);
  expect(run).toHaveBeenCalledTimes(3);
});

it("ignores an expired request and does nothing without a file", async () => {
  const run = vi.fn();
  expect(await continueAfterPlannedRestart({ dataDir: dir, delayMs: 0, run, store: store({}, {}) })).toEqual([]);
  await fs.writeFile(path.join(dir, plannedRestartFileName), JSON.stringify({ threadIds: ["a"], expiresAt: Date.now() - 1 }));
  expect(await continueAfterPlannedRestart({ dataDir: dir, delayMs: 0, run, store: store({ a: restarted("t-a") }, { a: "kyb" }) })).toEqual([]);
  expect(run).not.toHaveBeenCalled();
});
