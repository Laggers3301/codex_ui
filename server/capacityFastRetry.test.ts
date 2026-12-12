import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "./appErrors.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapacityEvidence } from "./capacityEvidence.js";
import type { CapacityRetryLogRecord } from "./capacityRetryLog.js";
import {
  CapacityFastRetry, FAST_RETRY_COMPACT_CONTINUATION, FAST_RETRY_CONTINUATION, FAST_RETRY_DELAYS_MS, FAST_RETRY_MAX_ATTEMPTS, STALL_CONTINUE_MAX_ATTEMPTS, capacityFastRetryEnabled, fastRetryContinuationParams, isModelProgress,
  stallAutoContinueEnabled, stallContinuationText, capacityFailoverEnabled,
  type CapacityFastRetryDeps, type CapacityFastRetryOptions
} from "./capacityFastRetry.js";
import { DiagnosticsRecorder } from "./diagnosticsRecorder.js";
import { ProjectStore } from "./db.js";
import { isInternalUserMessageText } from "./internalUserMessage.js";
import type { WatchdogTurn } from "./turnWatchdog.js";
import type { UpstreamRetry } from "./upstreamRetries.js";
import { isInternalAgentMessageText } from "../shared/internalAgentMessage.js";
import { isInternalRuntimeUserText } from "../src/runtimeUserMessages.js";

const CAPACITY = "Selected model is at capacity. Please try a different model.";
const N = FAST_RETRY_MAX_ATTEMPTS;
const FIRST = FAST_RETRY_DELAYS_MS[0];
/** The opt-in account switch (CODEX_WEB_CAPACITY_FAILOVER=1) with the 4-attempt back-off its tests were written for. */
const LEGACY_STEPS = [3_000, 10_000, 20_000, 40_000];
const SWITCHING: CapacityFastRetryOptions = { failover: true, maxAttempts: 4, delaysMs: LEGACY_STEPS };
const THREAD = "thread-1";
const ORIGINAL = "original secret task: refactor the billing module";

type Call = { method: string; params: any };

function harness(overrides: Partial<CapacityFastRetryDeps> = {}, options: CapacityFastRetryOptions = {}) {
  const calls: Call[] = [];
  const turns = new Map<string, WatchdogTurn>();
  const active = new Map<string, string>();
  const starting = new Set<string>();
  const recovery: Record<string, any> = {
    [THREAD]: { threadId: THREAD, userId: "u1", error: null, job: null,
      template: { threadId: THREAD, input: [{ type: "text", text: ORIGINAL, text_elements: [] }], cwd: "/work/project", model: "gpt-6.1-sol", effort: "high",
        approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" }, collaborationMode: { mode: "default", settings: { model: "gpt-6.1-sol" } }, config: { "features.x": true } } }
  };
  const progress: string[] = [];
  const released: string[] = [];
  const interrupted: Array<{ turnId: string; error?: unknown; stopRequested?: string }> = [];
  let nextTurn = 2;
  const recorder = new DiagnosticsRecorder();
  const deps: CapacityFastRetryDeps = {
    bridge: {
      request: async (method: string, params?: unknown) => {
        calls.push({ method, params });
        if (method === "turn/start") return { turn: { id: `turn-${nextTurn++}` } };
        if (method === "thread/read") return { thread: { status: { type: "idle" } } };
        return {};
      }
    },
    store: {
      getThreadOwner: (threadId: string) => ({ threadId, userId: "u1", projectId: "p1", rootPath: "/work/project", modelOverride: "gpt-6.1-sol", reasoningEffortOverride: "high" }) as any,
      getThreadExecutionSettings: () => ({ sandbox: "workspace-write", approvalPolicy: "on-request" }),
      getTurnRecoveryState: (threadId: string) => recovery[threadId] ?? null
    },
    guards: { activeTurnsByThread: active, startingThreads: starting },
    retries: {
      pending: () => false,
      requestStop: (_userId, threadId, turnId) => { recovery[threadId] = { ...recovery[threadId], stopRequestedTurnId: turnId }; },
      interrupted: (_userId, threadId, turnId, error) => interrupted.push({ turnId, error, stopRequested: recovery[threadId]?.stopRequestedTurnId })
    },
    findTurn: turnId => turns.get(turnId) ?? null,
    eligibleThread: () => true,
    otherRecovery: () => false,
    beforeStart: async () => undefined,
    prepare: async () => undefined,
    accepted: (threadId, _requestId, result) => {
      const id = (result as { turn: { id: string } }).turn.id;
      active.set(threadId, id);
      return id;
    },
    released: threadId => { released.push(threadId); },
    progressChanged: turnId => { progress.push(turnId); },
    ...overrides
  };
  const fast = new CapacityFastRetry(deps, { enabled: true, jitter: () => 0, recorder, log: () => undefined, ...options });
  /** What socket.ts does on turn/started: watchdog record, active guard, then the controller. */
  const startTurn = (turnId: string, accountId = "acct-1") => {
    const now = Date.now();
    turns.set(turnId, { userId: "u1", accountId, threadId: THREAD, turnId, startedAt: now, lastProgressAt: now, lastProgressMethod: "turn/started",
      phase: "running", diagnosed: false, lastProbeAt: null, probeToken: null, lastProbeState: null, activeFlags: [], revision: 0 });
    active.set(THREAD, turnId);
    fast.turnStarted(THREAD, turnId);
  };
  /** What socket.ts does on turn/completed (the guard is released right after the controller runs). */
  const endTurn = (turnId: string, status: string) => {
    const continues = fast.turnCompleted(THREAD, turnId, status);
    turns.delete(turnId);
    if (active.get(THREAD) === turnId) active.delete(THREAD);
    return continues;
  };
  const retry = (turnId: string, overrides: Partial<UpstreamRetry> = {}): UpstreamRetry => ({
    accountId: "acct-1", accountKind: "codex-account", turnId, kind: "sampling", retries: 1, maxRetries: 5, delayMs: 323_997, reason: CAPACITY, at: Date.now(), ...overrides
  });
  const count = (method: string) => calls.filter(call => call.method === method).length;
  const starts = () => calls.filter(call => call.method === "turn/start").map(call => call.params);
  return { fast, deps, calls, turns, active, starting, recovery, progress, released, interrupted, recorder, startTurn, endTurn, retry, count, starts };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("capacity fast retry", () => {
  it("interrupts a turn parked on 'at capacity' after 10 s and continues it on the same thread with a hidden note", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    expect(h.fast.notice("turn-1")).toMatchObject({ attempt: 1, maxAttempts: N });
    expect(h.fast.notice("turn-1")!.message).toContain(`上游容量不足，正在快速重试（第 1/${N} 次）`);
    expect(h.fast.notice("turn-1")!.message).not.toMatch(/分钟后自动重试/);

    await vi.advanceTimersByTimeAsync(FIRST - 1);
    expect(h.count("turn/interrupt")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls.find(call => call.method === "turn/interrupt")?.params).toEqual({ threadId: THREAD, turnId: "turn-1" });
    expect(h.count("turn/start")).toBe(0); // nothing starts before Codex confirms the end of the turn

    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    expect(h.starting.has(THREAD)).toBe(true); // queued submissions wait for the continuation
    await vi.advanceTimersByTimeAsync(0);

    expect(h.count("turn/start")).toBe(1);
    const params = h.starts()[0];
    expect(params).toMatchObject({ threadId: THREAD, model: "gpt-6.1-sol", effort: "high", cwd: "/work/project", approvalPolicy: "on-request", config: { "features.x": true } });
    expect(params.collaborationMode).toEqual({ mode: "default", settings: { model: "gpt-6.1-sol", reasoning_effort: "high" } });
    expect(params).not.toHaveProperty("sandboxPolicy"); // keeps the loaded thread's (the interrupted turn's) sandbox
    expect(params.input).toEqual([{ type: "text", text: FAST_RETRY_CONTINUATION, text_elements: [] }]);
    expect(JSON.stringify(params)).not.toContain(ORIGINAL);
    expect(h.starting.has(THREAD)).toBe(false);
    expect(h.interrupted).toEqual([]);
    expect(h.released).toEqual([]);

    // The banner follows the continuation until the model answers; the user message item does not count.
    expect(h.fast.notice("turn-2")).toMatchObject({ attempt: 1 });
    h.startTurn("turn-2");
    expect(h.progress).toContain("turn-2");
    expect(h.fast.progress(THREAD, "turn-2", { method: "item/started", params: { item: { type: "userMessage" } } })).toBe(false);
    expect(h.fast.progress(THREAD, "turn-2", { method: "item/agentMessage/delta", params: { delta: "继续" } })).toBe(true);
    expect(h.fast.notice("turn-2")).toBeNull();
    expect(h.recorder.recentFastRetries()).toEqual([expect.objectContaining({ threadId: THREAD, turnId: "turn-1", newTurnId: "turn-2", attempt: 1, outcome: "connected", waitMs: FIRST })]);
    expect(h.recorder.fastRetrySummary(60 * 60_000)).toMatchObject({ attempts: 1, connected: 1, successRate: 1 });
  });

  it("counts only a model response as the continuation getting through", () => {
    expect(isModelProgress({ method: "item/agentMessage/delta", params: { delta: "x" } })).toBe(true);
    expect(isModelProgress({ method: "item/reasoning/summaryTextDelta", params: { delta: "x" } })).toBe(true);
    expect(isModelProgress({ method: "item/started", params: { item: { type: "reasoning" } } })).toBe(true);
    expect(isModelProgress({ method: "item/completed", params: { item: { type: "contextCompaction" } } })).toBe(true);
    expect(isModelProgress({ method: "item/started", params: { item: { type: "contextCompaction" } } })).toBe(false);
    expect(isModelProgress({ method: "item/completed", params: { item: { type: "userMessage" } } })).toBe(false);
    expect(isModelProgress({ method: "turn/diff/updated", params: {} })).toBe(false);
  });

  it("hides the continuation note everywhere and never repeats the original input", () => {
    expect(isInternalUserMessageText(FAST_RETRY_CONTINUATION)).toBe(true);
    expect(isInternalRuntimeUserText(FAST_RETRY_CONTINUATION)).toBe(true);
    expect(isInternalAgentMessageText(FAST_RETRY_CONTINUATION)).toBe(true);
    expect(FAST_RETRY_CONTINUATION).toMatch(/^<codex_internal_retry>[\s\S]*<\/codex_internal_retry>$/);
    expect(FAST_RETRY_CONTINUATION).toContain("不是用户的中断");
    expect(FAST_RETRY_CONTINUATION).toContain("不要重复已经完成的步骤");
    const store = { getThreadOwner: () => ({ rootPath: "/root", modelOverride: null, reasoningEffortOverride: null }) as any, getThreadExecutionSettings: () => null };
    expect(fastRetryContinuationParams(store, THREAD, "u1", null)).toEqual({ threadId: THREAD, cwd: "/root", input: [{ type: "text", text: FAST_RETRY_CONTINUATION, text_elements: [] }] });
  });

  it.each<[string, (h: ReturnType<typeof harness>) => UpstreamRetry]>([
    ["another upstream error", h => h.retry("turn-1", { reason: "stream disconnected before completion" })],
    ["a short server wait", h => h.retry("turn-1", { delayMs: 30_000 })],
    ["a compaction failing for another reason", h => h.retry("turn-1", { kind: "compact", delayMs: null, retries: 1, maxRetries: 2, reason: "stream disconnected before completion" })],
    ["a compaction Codex retries within seconds (0.177 logs its delay)", h => h.retry("turn-1", { kind: "compact", delayMs: 5_000, retries: 1, maxRetries: 2 })],
    ["a compaction whose retry wait is almost over", h => { h.turns.get("turn-1")!.lastProgressAt = Date.now() - 330_000; return h.retry("turn-1", { kind: "compact", delayMs: null, retries: 1, maxRetries: 2, at: Date.now() - 325_000 }); }],
    ["an API-provider account (ark, mimo)", h => h.retry("turn-1", { accountKind: "api-provider" })],
    ["a record from another account", h => h.retry("turn-1", { accountId: "acct-2" })],
    ["a turn that has already ended", h => { h.endTurn("turn-1", "failed"); return h.retry("turn-1"); }],
    ["a turn that is no longer the thread's active one", h => { h.active.set(THREAD, "turn-9"); return h.retry("turn-1"); }],
    ["progress after the record", h => { h.turns.get("turn-1")!.lastProgressAt = Date.now() + 5_000; return h.retry("turn-1"); }],
    ["a user stop", h => { h.recovery[THREAD].stopRequestedTurnId = "turn-1"; return h.retry("turn-1"); }],
    ["a turn waiting on sub-agents", h => { h.turns.get("turn-1")!.phase = "waiting_subagents"; return h.retry("turn-1"); }],
    ["a wait that is almost over", h => { h.turns.get("turn-1")!.lastProgressAt = Date.now() - 330_000; return h.retry("turn-1", { at: Date.now() - 320_000 }); }]
  ])("leaves Codex's own retry alone for %s", async (_name, build) => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(build(h));
    expect(h.fast.notice("turn-1")).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.count("turn/interrupt")).toBe(0);
    expect(h.count("turn/start")).toBe(0);
  });

  it.each<[string, Partial<CapacityFastRetryDeps>, CapacityFastRetryOptions]>([
    ["a Claude, side-chat or archived thread", { eligibleThread: () => false }, {}],
    ["another pool recovery on the thread", { otherRecovery: () => true }, {}],
    ["a pending retry-queue job", { retries: { pending: () => true, requestStop: () => undefined, interrupted: () => undefined } }, {}],
    ["CODEX_WEB_CAPACITY_FAST_RETRY=0", {}, { enabled: false }]
  ])("does not act on %s", async (_name, overrides, options) => {
    const h = harness(overrides, options);
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.count("turn/interrupt")).toBe(0);
    expect(h.fast.notice("turn-1")).toBeNull();
  });

  it("reads the switch from the environment, on by default", () => {
    expect(capacityFastRetryEnabled({})).toBe(true);
    expect(capacityFastRetryEnabled({ CODEX_WEB_CAPACITY_FAST_RETRY: "1" })).toBe(true);
    expect(capacityFastRetryEnabled({ CODEX_WEB_CAPACITY_FAST_RETRY: "0" })).toBe(false);
  });

  it.each<[string, (h: ReturnType<typeof harness>) => void, boolean]>([
    ["the user stops the turn", h => h.fast.userStop(THREAD, "turn-1"), false],
    ["Codex gets through on its own", h => { h.turns.get("turn-1")!.lastProgressAt = Date.now() + 1_500; h.fast.progress(THREAD, "turn-1", { method: "item/agentMessage/delta", params: { delta: "x" } }); }, false],
    ["the turn ends", h => h.endTurn("turn-1", "completed"), false],
    ["the user steers new input into the turn", h => h.fast.userInput(THREAD, "turn-1"), true]
  ])("cancels a scheduled retry when %s", async (_name, act, refreshesBanner) => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    act(h);
    expect(h.fast.notice("turn-1")).toBeNull();
    expect(h.progress.includes("turn-1")).toBe(refreshesBanner);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.count("turn/interrupt")).toBe(0);
    // A later record for the same turn does not bring it back after a stop or steer.
    if (h.turns.has("turn-1")) {
      h.fast.onUpstreamRetry(h.retry("turn-1", { retries: 2 }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.count("turn/interrupt")).toBe(_name.includes("Codex gets through") ? 1 : 0);
    }
  });

  it("tries at most eight times per user turn, 10 s to 1 min after each record, on the same account, then leaves Codex to wait", async () => {
    expect(FAST_RETRY_DELAYS_MS).toHaveLength(N);
    expect(FAST_RETRY_DELAYS_MS[0]).toBeGreaterThanOrEqual(10_000); // a conversation's next request right after a rejection is usually turned away too
    expect(FAST_RETRY_DELAYS_MS.every((step, i) => step <= 60_000 && (i === 0 || step >= FAST_RETRY_DELAYS_MS[i - 1]))).toBe(true);
    expect(FAST_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeLessThan(6 * 60_000); // no longer in all than Codex's own single wait plus a little
    const h = harness();
    h.startTurn("turn-1");
    let current = "turn-1";
    for (let attempt = 1; attempt <= N; attempt += 1) {
      h.fast.onUpstreamRetry(h.retry(current));
      expect(h.fast.notice(current)?.attempt).toBe(attempt);
      await vi.advanceTimersByTimeAsync(FAST_RETRY_DELAYS_MS[attempt - 1] - 1);
      expect(h.count("turn/interrupt")).toBe(attempt - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.count("turn/interrupt")).toBe(attempt);
      expect(h.endTurn(current, "interrupted")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      current = `turn-${attempt + 1}`;
      h.startTurn(current);
    }
    h.fast.onUpstreamRetry(h.retry(current));
    expect(h.fast.notice(current)).toBeNull(); // the original "约 N 分钟后自动重试" text and 换号继续 come back
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.count("turn/interrupt")).toBe(N);
    expect(h.count("turn/start")).toBe(N);
    expect(h.recorder.recentFastRetries().map(event => event.outcome)).toEqual(Array(N).fill("capacity_again"));
    expect(h.recorder.fastRetrySummary(60 * 60_000)).toMatchObject({ attempts: N, capacityAgain: N, successRate: 0 });
  });

  it("starts counting again after a normal finish or a new user message", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    h.endTurn("turn-1", "interrupted");
    await vi.advanceTimersByTimeAsync(0);
    h.startTurn("turn-2");
    h.fast.onUpstreamRetry(h.retry("turn-2"));
    expect(h.fast.notice("turn-2")?.attempt).toBe(2); // the continuation shares the user turn's budget
    await vi.advanceTimersByTimeAsync(10_000);
    h.endTurn("turn-2", "interrupted");
    await vi.advanceTimersByTimeAsync(0);
    h.startTurn("turn-3");
    h.fast.progress(THREAD, "turn-3", { method: "item/agentMessage/delta", params: { delta: "ok" } });
    h.endTurn("turn-3", "completed");

    h.startTurn("user-turn-a"); // the user's next message
    h.fast.onUpstreamRetry(h.retry("user-turn-a"));
    expect(h.fast.notice("user-turn-a")?.attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(FIRST);
    h.endTurn("user-turn-a", "interrupted");
    await vi.advanceTimersByTimeAsync(0);
    h.startTurn("turn-4");

    // A turn the pool did not start (the user's new message) resets the count without a normal finish.
    h.endTurn("turn-4", "failed");
    h.startTurn("user-turn-b");
    h.fast.onUpstreamRetry(h.retry("user-turn-b"));
    expect(h.fast.notice("user-turn-b")?.attempt).toBe(1);
  });

  it("lets a user stop win while the pool's interrupt is in flight", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    h.fast.userStop(THREAD, "turn-1");
    expect(h.endTurn("turn-1", "interrupted")).toBe(false); // socket.ts records it as the user's stop
    expect(h.recovery[THREAD].stopRequestedTurnId).toBe("turn-1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.count("turn/start")).toBe(0);
    expect(h.recorder.recentFastRetries()[0].outcome).toBe("stopped");
  });

  it("does not start the continuation when the user stops during the hand-over", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    h.fast.userStop(THREAD, "turn-1"); // the page still showed turn-1
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(0);
    expect(h.interrupted).toEqual([{ turnId: "turn-1", error: undefined, stopRequested: "turn-1" }]);
    expect(h.released).toEqual([THREAD]);
    expect(h.starting.has(THREAD)).toBe(false);
  });

  it("stops a running continuation when the user stops the turn their page still shows", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    h.endTurn("turn-1", "interrupted");
    await vi.advanceTimersByTimeAsync(0);
    h.startTurn("turn-2");
    h.fast.userStop(THREAD, "turn-1");
    expect(h.calls.filter(call => call.method === "turn/interrupt").at(-1)?.params).toEqual({ threadId: THREAD, turnId: "turn-2" });
    h.recovery[THREAD].stopRequestedTurnId = "turn-1"; // the stop handler records the turn it was given
    expect(h.endTurn("turn-2", "interrupted")).toBe(false);
    expect(h.recovery[THREAD].stopRequestedTurnId).toBe("turn-2");
    expect(h.recorder.recentFastRetries()[0].outcome).toBe("stopped");
  });

  it("falls back to the normal interrupted-turn card when the continuation cannot start", async () => {
    const h = harness({ beforeStart: async () => { throw new AppError("quota_exceeded", "今日额度已用完。"); } });
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(0);
    expect(h.interrupted).toHaveLength(1);
    expect(AppError.from(h.interrupted[0].error)).toMatchObject({ code: "upstream_capacity", source: "provider" });
    expect(AppError.from(h.interrupted[0].error).originalMessage).toContain("今日额度已用完");
    expect(h.released).toEqual([THREAD]);
    expect(h.recorder.recentFastRetries()[0].outcome).toBe("start_failed");
  });

  it("drops the fast-retry banner when Codex does not confirm the interrupt, but still continues on a late confirmation", async () => {
    const h = harness({}, { interruptConfirmMs: 5_000 });
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.fast.notice("turn-1")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.fast.notice("turn-1")).toBeNull();
    expect(h.progress).toContain("turn-1");
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(1);
  });

  it("keeps the attempt budget when another turn takes over right after the pool's interrupt", async () => {
    const h = harness();
    h.startTurn("turn-1");
    let current = "turn-1";
    for (let attempt = 1; attempt <= N; attempt += 1) {
      h.fast.onUpstreamRetry(h.retry(current));
      expect(h.fast.notice(current)?.attempt).toBe(attempt);
      await vi.advanceTimersByTimeAsync(FAST_RETRY_DELAYS_MS[attempt - 1]);
      expect(h.endTurn(current, "interrupted")).toBe(true);
      current = `goal-${attempt}`;
      h.startTurn(current); // e.g. Codex continues an active goal before the pool's turn/start
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(h.count("turn/start")).toBe(0);
    expect(h.recorder.recentFastRetries().every(event => event.outcome === "preempted")).toBe(true);
    h.fast.onUpstreamRetry(h.retry(current));
    expect(h.fast.notice(current)).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.count("turn/interrupt")).toBe(N);
  });

  it("treats an interrupt it did not send as somebody else's", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    expect(h.endTurn("turn-1", "interrupted")).toBe(false); // e.g. watchdog or runtime exit before the pool acted
    h.startTurn("turn-5");
    h.fast.onUpstreamRetry(h.retry("turn-5"));
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.fast.turnCompleted(THREAD, "turn-5", "interrupted", true)).toBe(false); // external stop (resource pressure)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.count("turn/start")).toBe(0);
  });
});

describe("stall continuation", () => {
  const stall = (h: ReturnType<typeof harness>, turnId: string, source: "watchdog" | "user" = "watchdog", silentForMs = 600_000) =>
    h.fast.stallContinue(h.turns.get(turnId)!, source, silentForMs);

  it("interrupts a silent turn at once and continues it with a hidden note that says why", async () => {
    const h = harness();
    h.startTurn("turn-1");
    expect(stall(h, "turn-1")).toBeNull();
    expect(h.fast.notice("turn-1")).toMatchObject({ kind: "stall", attempt: 1, maxAttempts: STALL_CONTINUE_MAX_ATTEMPTS });
    expect(h.fast.notice("turn-1")!.message).toContain("号池已自动中断并在当前会话继续（第 1/2 次）");
    expect(h.progress).toContain("turn-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls.find(call => call.method === "turn/interrupt")?.params).toEqual({ threadId: THREAD, turnId: "turn-1" });
    expect(h.fast.poolInterrupted(THREAD, "turn-1")).toBe(true);

    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(1);
    const params = h.starts()[0];
    expect(params).toMatchObject({ threadId: THREAD, model: "gpt-6.1-sol", effort: "high", approvalPolicy: "on-request" });
    expect(params).not.toHaveProperty("sandboxPolicy");
    const text = params.input[0].text as string;
    expect(text).toBe(stallContinuationText(600_000, "watchdog"));
    expect(text).toContain("约 10 分钟没有任何进展");
    expect(isInternalUserMessageText(text)).toBe(true);
    expect(isInternalRuntimeUserText(text)).toBe(true);
    expect(JSON.stringify(params)).not.toContain(ORIGINAL);
    expect(h.interrupted).toEqual([]);
    // Capacity statistics stay about capacity.
    expect(h.recorder.recentFastRetries()).toEqual([]);

    h.startTurn("turn-2");
    expect(h.fast.notice("turn-2")).toMatchObject({ kind: "stall", attempt: 1 });
    expect(h.fast.progress(THREAD, "turn-2", { method: "item/agentMessage/delta", params: { delta: "继续" } })).toBe(true);
    expect(h.fast.notice("turn-2")).toBeNull();
  });

  it("continues automatically at most twice per user turn; the user's own press still works", async () => {
    const h = harness();
    h.startTurn("turn-1");
    let current = "turn-1";
    for (let attempt = 1; attempt <= STALL_CONTINUE_MAX_ATTEMPTS; attempt += 1) {
      expect(stall(h, current)).toBeNull();
      expect(h.fast.notice(current)?.attempt).toBe(attempt);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.endTurn(current, "interrupted")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      current = `turn-${attempt + 1}`;
      h.startTurn(current);
    }
    expect(stall(h, current)).toBe("exhausted");
    expect(h.count("turn/interrupt")).toBe(2);
    expect(stall(h, current, "user", 180_000)).toBeNull();
    expect(h.fast.notice(current)!.message).toBe("已中断静默的一轮，正在当前会话继续。已完成的步骤会保留。");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.endTurn(current, "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.starts().at(-1)!.input[0].text).toBe(stallContinuationText(180_000, "user"));

    // The user's next message starts a new budget.
    h.endTurn("turn-4", "completed");
    h.startTurn("user-turn-b");
    expect(stall(h, "user-turn-b")).toBeNull();
    expect(h.fast.notice("user-turn-b")?.attempt).toBe(1);
  });

  it("only the automatic continuation follows CODEX_WEB_STALL_AUTO_CONTINUE", () => {
    expect(stallAutoContinueEnabled({})).toBe(true);
    expect(stallAutoContinueEnabled({ CODEX_WEB_STALL_AUTO_CONTINUE: "0" })).toBe(false);
    const h = harness({}, { stallAutoContinue: false });
    h.startTurn("turn-1");
    expect(stall(h, "turn-1")).toBe("disabled");
    expect(h.count("turn/interrupt")).toBe(0);
    expect(stall(h, "turn-1", "user")).toBeNull();
  });

  it.each<[string, (h: ReturnType<typeof harness>) => void, string]>([
    ["a turn waiting for approval", h => { h.turns.get("turn-1")!.phase = "waiting_approval"; }, "waiting_phase"],
    ["a turn that is no longer active", h => { h.active.set(THREAD, "turn-9"); }, "not_active_turn"],
    ["a user stop", h => { h.recovery[THREAD].stopRequestedTurnId = "turn-1"; }, "user_stopped"],
    ["steered input Codex may still hold", h => h.fast.userInput(THREAD, "turn-1"), "steered_input_pending"],
    ["another recovery on the thread", h => { h.starting.add(THREAD); }, "other_recovery"]
  ])("declines %s", (_name, arrange, reason) => {
    const h = harness();
    h.startTurn("turn-1");
    arrange(h);
    expect(stall(h, "turn-1")).toBe(reason);
    expect(h.fast.notice("turn-1")).toBeNull();
  });

  it("declines Claude, side-chat and archived threads", () => {
    const h = harness({ eligibleThread: () => false });
    h.startTurn("turn-1");
    expect(stall(h, "turn-1")).toBe("not_codex_thread");
  });

  it("hands a failed interrupt back to the caller, which then stops the turn as before", async () => {
    const failures: unknown[] = [];
    const h = harness();
    const request = h.deps.bridge.request;
    h.deps.bridge.request = async (method: string, params?: unknown) => {
      if (method === "turn/interrupt") { h.calls.push({ method, params }); throw new Error("runtime busy"); }
      return request(method, params);
    };
    h.startTurn("turn-1");
    expect(h.fast.stallContinue(h.turns.get("turn-1")!, "watchdog", 600_000, error => failures.push(error))).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    expect(h.fast.notice("turn-1")).toBeNull();
    expect(h.fast.poolInterrupted(THREAD, "turn-1")).toBe(false);
    expect(h.endTurn("turn-1", "interrupted")).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(0);
  });

  it("falls back to the interrupted-turn card with the stall reason when the continuation cannot start", async () => {
    const h = harness({ beforeStart: async () => { throw new AppError("quota_exceeded", "今日额度已用完。"); } });
    h.startTurn("turn-1");
    expect(stall(h, "turn-1")).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(0);
    expect(AppError.from(h.interrupted[0].error)).toMatchObject({ code: "stalled_turn" });
    expect(AppError.from(h.interrupted[0].error).message).toContain("未能在当前会话自动继续");
    expect(h.released).toEqual([THREAD]);
  });

  it("lets a user stop during the hand-over win", async () => {
    const h = harness();
    h.startTurn("turn-1");
    expect(stall(h, "turn-1", "user", 200_000)).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    h.fast.userStop(THREAD, "turn-1");
    expect(h.endTurn("turn-1", "interrupted")).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.count("turn/start")).toBe(0);
  });

  it("takes over from a capacity retry that is only scheduled", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    expect(h.fast.notice("turn-1")?.kind).toBe("capacity");
    expect(stall(h, "turn-1")).toBeNull();
    expect(h.fast.notice("turn-1")?.kind).toBe("stall");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.count("turn/interrupt")).toBe(1);
    expect(stall(h, "turn-1")).toBe("already_handling");
  });
});

describe("capacity account failover", () => {
  type FailoverInput = Parameters<NonNullable<CapacityFastRetryDeps["capacityFailover"]>>[0];
  /** One fast-retry cycle: `turnId` hits "at capacity" on `accountId`, the pool interrupts it after
   *  `stepMs` and the continuation is started (or not). */
  const failOnce = async (h: ReturnType<typeof harness>, turnId: string, accountId: string, stepMs: number) => {
    h.startTurn(turnId, accountId);
    h.fast.onUpstreamRetry(h.retry(turnId, { accountId }));
    await vi.advanceTimersByTimeAsync(stepMs);
    h.endTurn(turnId, "interrupted");
    await vi.advanceTimersByTimeAsync(0);
  };
  const setup = (options: CapacityFastRetryOptions = {}, candidates: string[] = ["acct-2", "acct-3"]) => {
    const logs: Array<Record<string, unknown>> = [];
    const failover = vi.fn(async (input: FailoverInput) => ({ sourceAccountId: "acct-1", targetAccountId: input.targetAccountId }));
    const candidateCalls: Array<ReadonlySet<string>> = [];
    const h = harness({
      capacityFailover: failover,
      capacityFailoverCandidates: input => { candidateCalls.push(input.excludedAccountIds); return candidates.filter(id => !input.excludedAccountIds.has(id)); }
    }, { ...SWITCHING, log: (event, detail) => logs.push({ event, ...detail }), ...options });
    return { h, failover, logs, candidateCalls };
  };

  it("keeps the first three retries on the account and switches on the fourth, without replaying the prompt", async () => {
    const { h, failover, logs } = setup();
    await failOnce(h, "turn-1", "acct-1", 3_000);
    await failOnce(h, "turn-2", "acct-1", 10_000);
    await failOnce(h, "turn-3", "acct-1", 20_000);
    expect(failover).not.toHaveBeenCalled();
    expect(h.starts()).toHaveLength(3);

    await failOnce(h, "turn-4", "acct-1", 40_000);
    expect(failover).toHaveBeenCalledTimes(1);
    expect(failover.mock.calls[0][0]).toMatchObject({ threadId: THREAD, turnId: "turn-4", model: "gpt-6.1-sol", targetAccountId: "acct-2", reason: "consecutive_failures" });
    expect([...failover.mock.calls[0][0].excludedAccountIds]).toContain("acct-1");
    expect(h.starts()).toHaveLength(4);
    expect(JSON.stringify(h.starts()[3])).not.toContain(ORIGINAL);
    expect(logs).toContainEqual(expect.objectContaining({ event: "account_switched", reason: "consecutive_failures", sourceAccountId: "acct-1", targetAccountId: "acct-2", attempt: 4 }));
  });

  it("switches early only when this account keeps failing the model and another clearly does better", async () => {
    const evidence = new CapacityEvidence();
    // acct-1: 5 of 6 recent attempts at capacity (the retry below makes 6 of 7); acct-3: 1 of 5.
    for (let index = 0; index < 5; index += 1) evidence.failure("acct-1", "gpt-6.1-sol");
    evidence.success("acct-1", "gpt-6.1-sol");
    evidence.failure("acct-3", "gpt-6.1-sol");
    for (let index = 0; index < 4; index += 1) evidence.success("acct-3", "gpt-6.1-sol");
    const { h, failover, logs } = setup({ evidence });
    await failOnce(h, "turn-1", "acct-1", 3_000);
    expect(failover).not.toHaveBeenCalled(); // never on the first retry
    await failOnce(h, "turn-2", "acct-1", 10_000);
    expect(failover).toHaveBeenCalledTimes(1);
    expect(failover.mock.calls[0][0]).toMatchObject({ targetAccountId: "acct-3", reason: "account_evidence" });
    expect(logs).toContainEqual(expect.objectContaining({ event: "account_switched", reason: "account_evidence", attempt: 2,
      evidence: expect.objectContaining({ targetSamples: 5, targetFailureRate: 0.2 }) }));
  });

  it("does not switch early on a failing account when no candidate has enough evidence of doing better", async () => {
    const evidence = new CapacityEvidence();
    for (let index = 0; index < 6; index += 1) evidence.failure("acct-1", "gpt-6.1-sol");
    for (let index = 0; index < 3; index += 1) evidence.success("acct-3", "gpt-6.1-sol"); // 3 samples: too few
    const { h, failover } = setup({ evidence });
    await failOnce(h, "turn-1", "acct-1", 3_000);
    await failOnce(h, "turn-2", "acct-1", 10_000);
    await failOnce(h, "turn-3", "acct-1", 20_000);
    expect(failover).not.toHaveBeenCalled();
    await failOnce(h, "turn-4", "acct-1", 40_000);
    expect(failover.mock.calls[0][0]).toMatchObject({ targetAccountId: "acct-2", reason: "consecutive_failures" });
  });

  it("counts a turn's first model response as a success and every capacity record as a failure", async () => {
    const { h } = setup();
    h.startTurn("turn-1", "acct-1");
    h.fast.progress(THREAD, "turn-1", { method: "item/agentMessage/delta", params: { delta: "a" } });
    h.fast.progress(THREAD, "turn-1", { method: "item/agentMessage/delta", params: { delta: "b" } });
    expect(h.fast.evidence.stats("acct-1", "gpt-6.1-sol")).toEqual({ samples: 1, failures: 0, failureRate: 0 });
    h.fast.onUpstreamRetry(h.retry("turn-1", { delayMs: 30_000 })); // a short wait is left to Codex but still counts
    h.fast.progress(THREAD, "turn-1", { method: "item/agentMessage/delta", params: { delta: "c" } });
    expect(h.fast.evidence.stats("acct-1", "gpt-6.1-sol")).toEqual({ samples: 3, failures: 1, failureRate: 1 / 3 });
  });

  it("never switches unless CODEX_WEB_CAPACITY_FAILOVER=1", async () => {
    expect(capacityFailoverEnabled({})).toBe(false);
    expect(capacityFailoverEnabled({ CODEX_WEB_CAPACITY_FAILOVER: "0" })).toBe(false);
    expect(capacityFailoverEnabled({ CODEX_WEB_CAPACITY_FAILOVER: "1" })).toBe(true);
    const { h, failover, candidateCalls } = setup({ failover: false });
    for (const [turnId, step] of [["turn-1", 3_000], ["turn-2", 10_000], ["turn-3", 20_000], ["turn-4", 40_000]] as const) await failOnce(h, turnId, "acct-1", step);
    expect(failover).not.toHaveBeenCalled();
    expect(candidateCalls).toEqual([]);
    expect(h.starts()).toHaveLength(4);
  });

  it("stays on the conversation's account through all eight attempts by default", async () => {
    const failover = vi.fn(async (input: FailoverInput) => ({ sourceAccountId: "acct-1", targetAccountId: input.targetAccountId }));
    const candidates = vi.fn((_input: { excludedAccountIds: ReadonlySet<string> }) => ["acct-2", "acct-3"]);
    const h = harness({ capacityFailover: failover, capacityFailoverCandidates: candidates }, { failover: capacityFailoverEnabled({}) });
    let turnId = "turn-1";
    for (let attempt = 1; attempt <= N; attempt += 1) {
      h.startTurn(turnId, "acct-1");
      h.fast.onUpstreamRetry(h.retry(turnId));
      expect(h.fast.notice(turnId)?.attempt).toBe(attempt);
      await vi.advanceTimersByTimeAsync(FAST_RETRY_DELAYS_MS[attempt - 1]);
      h.endTurn(turnId, "interrupted");
      await vi.advanceTimersByTimeAsync(0);
      turnId = h.active.get(THREAD)!;
    }
    expect(h.starts()).toHaveLength(N);
    expect(failover).not.toHaveBeenCalled();
    expect(candidates).not.toHaveBeenCalled();
  });

  it("stays on the account and logs it when the fourth retry finds no other account", async () => {
    const { h, failover, logs } = setup({}, []);
    for (const [turnId, step] of [["turn-1", 3_000], ["turn-2", 10_000], ["turn-3", 20_000], ["turn-4", 40_000]] as const) await failOnce(h, turnId, "acct-1", step);
    expect(failover).not.toHaveBeenCalled();
    expect(h.starts()).toHaveLength(4);
    expect(logs).toContainEqual(expect.objectContaining({ event: "account_failover_unavailable", attempt: 4, reason: "consecutive_failures" }));
  });

  it("goes on retrying on the same account when the move itself fails", async () => {
    const { h, failover, logs } = setup();
    failover.mockRejectedValueOnce(new Error("resume refused"));
    for (const [turnId, step] of [["turn-1", 3_000], ["turn-2", 10_000], ["turn-3", 20_000], ["turn-4", 40_000]] as const) await failOnce(h, turnId, "acct-1", step);
    expect(failover).toHaveBeenCalledTimes(1);
    expect(h.starts()).toHaveLength(4);
    expect(h.interrupted).toEqual([]);
    expect(logs).toContainEqual(expect.objectContaining({ event: "account_switch_failed", error: "resume refused" }));
  });
});

describe("capacity account switch limits", () => {
  type FailoverInput = Parameters<NonNullable<CapacityFastRetryDeps["capacityFailover"]>>[0];
  const steps = LEGACY_STEPS;
  let directory: string;
  let store: ProjectStore;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-switches-"));
    store = new ProjectStore(path.join(directory, "store.sqlite"));
  });
  afterEach(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  /** A controller wired to the real switch table; `account.current` follows completed moves. */
  const controller = (candidates: string[], account = { current: "acct-1" }, options: CapacityFastRetryOptions = {}) => {
    const logs: Array<Record<string, unknown>> = [];
    const failover = vi.fn(async (input: FailoverInput) => {
      const sourceAccountId = account.current;
      account.current = input.targetAccountId;
      return { sourceAccountId, targetAccountId: input.targetAccountId };
    });
    const h = harness({
      capacityFailover: failover,
      capacityFailoverCandidates: input => candidates.filter(id => !input.excludedAccountIds.has(id)),
      accountSwitches: {
        leftSince: (threadId, since) => store.accountsLeftSince(threadId, since),
        record: entry => store.recordThreadAccountSwitch({ threadId: entry.threadId, userId: entry.userId, at: entry.at, turnId: entry.turnId,
          fromAccountId: entry.fromAccountId, fromLabel: null, toAccountId: entry.toAccountId, toLabel: null, reason: entry.reason,
          detail: { attempt: entry.attempt, failures: entry.attempt } })
      }
    }, { ...SWITCHING, log: (event, detail) => logs.push({ event, ...detail }), ...options });
    /** A user turn that hits "at capacity" four times in a row (the original request and three continuations). */
    const failingUserTurn = async (prefix: string) => {
      for (let index = 0; index < steps.length; index += 1) {
        const turnId = index === 0 ? `${prefix}-0` : h.active.get(THREAD) ?? `${prefix}-${index}`;
        h.startTurn(turnId, account.current);
        h.fast.onUpstreamRetry(h.retry(turnId, { accountId: account.current }));
        await vi.advanceTimersByTimeAsync(steps[index]);
        h.endTurn(turnId, "interrupted");
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    return { h, failover, logs, account, failingUserTurn };
  };

  it("moves a user turn at most once, even when the new account fails too", async () => {
    const evidence = new CapacityEvidence();
    for (let index = 0; index < 6; index += 1) evidence.failure("acct-1", "gpt-6.1-sol");
    for (let index = 0; index < 4; index += 1) evidence.success("acct-3", "gpt-6.1-sol");
    for (let index = 0; index < 4; index += 1) evidence.success("acct-2", "gpt-6.1-sol");
    const { failover, failingUserTurn, account } = controller(["acct-3", "acct-2"], undefined, { evidence });
    await failingUserTurn("user-a");
    expect(failover).toHaveBeenCalledTimes(1); // attempt 2 on evidence; attempts 3 and 4 stay on the new account
    expect(failover.mock.calls[0][0]).toMatchObject({ reason: "account_evidence", turnId: expect.any(String) });
    expect(account.current).toBe("acct-3");
    expect(store.threadAccountSwitches(THREAD)).toEqual([expect.objectContaining({ fromAccountId: "acct-1", toAccountId: "acct-3", reason: "account_evidence" })]);
  });

  it("never moves straight back within 6 hours, also after a restart, and stays put without another account", async () => {
    const first = controller(["acct-2", "acct-1"]);
    await first.failingUserTurn("user-a");
    expect(first.account.current).toBe("acct-2");
    first.h.fast.close();

    // A new process: the only other account is the one this thread just left.
    const restarted = controller(["acct-2", "acct-1"], first.account);
    await restarted.failingUserTurn("user-b");
    expect(restarted.failover).not.toHaveBeenCalled();
    expect(restarted.account.current).toBe("acct-2");
    expect(restarted.h.starts()).toHaveLength(4); // still retried on acct-2
    expect(restarted.logs).toContainEqual(expect.objectContaining({ event: "account_failover_unavailable", reason: "consecutive_failures", accountId: "acct-2" }));
    restarted.h.fast.close();

    // A third account is fine; the one left an hour ago still is not.
    vi.setSystemTime(Date.now() + 60 * 60_000);
    const third = controller(["acct-1", "acct-3"], first.account);
    await third.failingUserTurn("user-c");
    expect(third.failover.mock.calls[0][0].targetAccountId).toBe("acct-3");
    expect([...third.failover.mock.calls[0][0].excludedAccountIds].sort()).toEqual(["acct-1", "acct-2"]);
    third.h.fast.close();

    // Six hours after leaving acct-1 it is a candidate again.
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
    const later = controller(["acct-1"], first.account);
    await later.failingUserTurn("user-d");
    expect(later.failover.mock.calls[0][0].targetAccountId).toBe("acct-1");
    expect(store.threadAccountSwitches(THREAD).map(entry => `${entry.fromAccountId}>${entry.toAccountId}`)).toEqual(["acct-1>acct-2", "acct-2>acct-3", "acct-3>acct-1"]);
  });
});

describe("capacity retry log", () => {
  it("records every fast retry with same/switched, target and outcome, and the continuation's first request usage", async () => {
    const records: CapacityRetryLogRecord[] = [];
    const h = harness({
      capacityFailoverCandidates: () => ["acct-2"],
      capacityFailover: async input => ({ sourceAccountId: "acct-1", targetAccountId: input.targetAccountId })
    }, { ...SWITCHING, retryLog: { append: record => records.push(record) } });
    let turnId = "turn-1";
    for (const step of LEGACY_STEPS) {
      h.startTurn(turnId, "acct-1");
      h.fast.onUpstreamRetry(h.retry(turnId));
      await vi.advanceTimersByTimeAsync(step);
      h.endTurn(turnId, "interrupted");
      await vi.advanceTimersByTimeAsync(0);
      turnId = h.active.get(THREAD)!;
    }
    h.startTurn(turnId, "acct-2");
    h.fast.progress(THREAD, turnId, { method: "item/agentMessage/delta", params: { delta: "继续" } });
    h.fast.tokenUsage(turnId, { threadId: THREAD, turnId, tokenUsage: { last: { inputTokens: 147_000, cachedInputTokens: 0, outputTokens: 30 } } });
    h.fast.tokenUsage(turnId, { threadId: THREAD, turnId, tokenUsage: { last: { inputTokens: 148_000, cachedInputTokens: 147_000, outputTokens: 30 } } });
    const retries = records.filter(record => record.type === "fast_retry");
    expect(retries.map(record => [record.attempt, record.switch, record.outcome])).toEqual([[1, "same", "capacity_again"], [2, "same", "capacity_again"], [3, "same", "capacity_again"], [4, "switched", "connected"]]);
    expect(retries[3]).toMatchObject({ accountId: "acct-1", targetAccountId: "acct-2", switchReason: "consecutive_failures", model: "gpt-6.1-sol", stage: "sampling", newTurnId: turnId, waitMs: 40_000 });
    expect(records.filter(record => record.type === "first_usage")).toEqual([
      expect.objectContaining({ turnId, accountId: "acct-2", attempt: 4, switch: "switched", inputTokens: 147_000, cachedInputTokens: 0 })
    ]);
  });
});

describe("capacity fast retry for context compaction", () => {
  const compact = (h: ReturnType<typeof harness>, turnId: string, retries = 1) =>
    h.retry(turnId, { kind: "compact", delayMs: null, retries, maxRetries: 2 });

  it("interrupts a compaction parked on 'at capacity' and continues with a compaction-specific hidden note", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(compact(h, "turn-1"));
    expect(h.fast.notice("turn-1")).toMatchObject({ kind: "capacity", attempt: 1, maxAttempts: N });
    expect(h.fast.notice("turn-1")!.message).toContain(`上下文压缩遇到上游容量不足，正在快速重试（第 1/${N} 次）`);

    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.count("turn/interrupt")).toBe(1);
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.starts()[0].input).toEqual([{ type: "text", text: FAST_RETRY_COMPACT_CONTINUATION, text_elements: [] }]);
    expect(JSON.stringify(h.starts()[0])).not.toContain(ORIGINAL);

    // Codex compacts again before the continuation's first request; a finished compaction is the continuation getting through.
    h.startTurn("turn-2");
    expect(h.fast.notice("turn-2")!.message).toContain("上下文压缩");
    expect(h.fast.progress(THREAD, "turn-2", { method: "item/started", params: { item: { type: "contextCompaction" } } })).toBe(false);
    expect(h.fast.progress(THREAD, "turn-2", { method: "item/completed", params: { item: { type: "contextCompaction" } } })).toBe(true);
    expect(h.fast.notice("turn-2")).toBeNull();
    expect(h.recorder.recentFastRetries()).toEqual([expect.objectContaining({ turnId: "turn-1", newTurnId: "turn-2", outcome: "connected", serverDelayMs: null })]);
  });

  it("acts on a 0.177 compaction record that carries Codex's minutes-long delay", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1", { kind: "compact", delayMs: 340_000, retries: 1, maxRetries: 2 }));
    expect(h.fast.notice("turn-1")).toMatchObject({ kind: "capacity", attempt: 1 });
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(h.count("turn/interrupt")).toBe(1);
  });

  it("hides the compaction note like the other continuation notes", () => {
    expect(isInternalUserMessageText(FAST_RETRY_COMPACT_CONTINUATION)).toBe(true);
    expect(isInternalRuntimeUserText(FAST_RETRY_COMPACT_CONTINUATION)).toBe(true);
    expect(isInternalAgentMessageText(FAST_RETRY_COMPACT_CONTINUATION)).toBe(true);
    expect(FAST_RETRY_COMPACT_CONTINUATION).toMatch(/^<codex_internal_retry>[\s\S]*<\/codex_internal_retry>$/);
    expect(FAST_RETRY_COMPACT_CONTINUATION).toContain("不是用户的中断");
  });

  it("keeps its own budget: all compaction attempts even after model-request retries, then leaves Codex to wait", async () => {
    const h = harness();
    let current = "turn-1";
    h.startTurn(current);
    // Two model-request retries first (as in the 2026-12-06 incident).
    for (let i = 0; i < 2; i += 1) {
      h.fast.onUpstreamRetry(h.retry(current));
      await vi.advanceTimersByTimeAsync(FAST_RETRY_DELAYS_MS[i]);
      h.endTurn(current, "interrupted");
      await vi.advanceTimersByTimeAsync(0);
      current = `turn-${i + 2}`;
      h.startTurn(current);
    }
    for (let i = 0; i < N; i += 1) {
      h.fast.onUpstreamRetry(compact(h, current));
      expect(h.fast.notice(current)).toMatchObject({ attempt: i + 1 });
      await vi.advanceTimersByTimeAsync(FAST_RETRY_DELAYS_MS[i]);
      expect(h.endTurn(current, "interrupted")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      current = `turn-${i + 4}`;
      h.startTurn(current);
    }
    expect(h.count("turn/start")).toBe(N + 2);
    h.fast.onUpstreamRetry(compact(h, current));
    expect(h.fast.notice(current)).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.count("turn/interrupt")).toBe(N + 2);
    // Model-request retries still have their remaining attempts.
    h.fast.onUpstreamRetry(h.retry(current));
    expect(h.fast.notice(current)).toMatchObject({ attempt: 3 });
  });

  it("continues a turn whose compaction kept failing with a note that says so", async () => {
    const h = harness();
    h.startTurn("turn-1");
    expect(h.fast.stallContinue(h.turns.get("turn-1")!, "watchdog", 480_000, undefined, "compact_failed")).toBeNull();
    expect(h.endTurn("turn-1", "interrupted")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    const text = h.starts()[0].input[0].text as string;
    expect(text).toBe(stallContinuationText(480_000, "watchdog", "compact_failed"));
    expect(text).toContain("压缩上下文时多次遇到上游错误");
    expect(isInternalUserMessageText(text)).toBe(true);
  });
});
