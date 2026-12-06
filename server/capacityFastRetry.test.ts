import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "./appErrors.js";
import {
  CapacityFastRetry, FAST_RETRY_CONTINUATION, FAST_RETRY_DELAYS_MS, capacityFastRetryEnabled, fastRetryContinuationParams, isModelProgress,
  type CapacityFastRetryDeps, type CapacityFastRetryOptions
} from "./capacityFastRetry.js";
import { DiagnosticsRecorder } from "./diagnosticsRecorder.js";
import { isInternalUserMessageText } from "./internalUserMessage.js";
import type { WatchdogTurn } from "./turnWatchdog.js";
import type { UpstreamRetry } from "./upstreamRetries.js";
import { isInternalAgentMessageText } from "../shared/internalAgentMessage.js";
import { isInternalRuntimeUserText } from "../src/runtimeUserMessages.js";

const CAPACITY = "Selected model is at capacity. Please try a different model.";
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
  it("interrupts a turn parked on 'at capacity' after 3 s and continues it on the same thread with a hidden note", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    expect(h.fast.notice("turn-1")).toMatchObject({ attempt: 1, maxAttempts: 4 });
    expect(h.fast.notice("turn-1")!.message).toContain("上游容量不足，正在快速重试（第 1/4 次）");
    expect(h.fast.notice("turn-1")!.message).not.toMatch(/分钟后自动重试/);

    await vi.advanceTimersByTimeAsync(2_999);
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
    expect(h.recorder.recentFastRetries()).toEqual([expect.objectContaining({ threadId: THREAD, turnId: "turn-1", newTurnId: "turn-2", attempt: 1, outcome: "connected", waitMs: 3_000 })]);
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
    ["a compaction retry", h => h.retry("turn-1", { kind: "compact", delayMs: null })],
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

  it("tries at most four times per user turn, 3/10/20/40 s after each record, then leaves Codex to wait", async () => {
    const h = harness();
    h.startTurn("turn-1");
    let current = "turn-1";
    for (let attempt = 1; attempt <= 4; attempt += 1) {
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
    expect(h.count("turn/interrupt")).toBe(4);
    expect(h.count("turn/start")).toBe(4);
    expect(h.recorder.recentFastRetries().map(event => event.outcome)).toEqual(["capacity_again", "capacity_again", "capacity_again", "capacity_again"]);
    expect(h.recorder.fastRetrySummary(60 * 60_000)).toMatchObject({ attempts: 4, capacityAgain: 4, successRate: 0 });
  });

  it("starts counting again after a normal finish or a new user message", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    await vi.advanceTimersByTimeAsync(3_000);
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
    for (let attempt = 1; attempt <= 4; attempt += 1) {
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
    expect(h.count("turn/interrupt")).toBe(4);
  });

  it("treats an interrupt it did not send as somebody else's", async () => {
    const h = harness();
    h.startTurn("turn-1");
    h.fast.onUpstreamRetry(h.retry("turn-1"));
    expect(h.endTurn("turn-1", "interrupted")).toBe(false); // e.g. watchdog or runtime exit before the pool acted
    h.startTurn("turn-5");
    h.fast.onUpstreamRetry(h.retry("turn-5"));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.fast.turnCompleted(THREAD, "turn-5", "interrupted", true)).toBe(false); // external stop (resource pressure)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.count("turn/start")).toBe(0);
  });
});
