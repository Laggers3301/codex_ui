import { EventEmitter } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

vi.mock("./webPush.js", async importOriginal => ({ ...await importOriginal<typeof import("./webPush.js")>(), sendUserPush: vi.fn(async () => undefined) }));

import { createSessionCookie } from "./auth.js";
import { FAST_RETRY_CONTINUATION, stallContinuationText, type CapacityFastRetryOptions } from "./capacityFastRetry.js";
import type { CodexBridge } from "./codexBridge.js";
import { ProjectStore } from "./db.js";
import { diagnostics } from "./diagnosticsRecorder.js";
import { attachSocketServer } from "./socket.js";
import { resetTurnFailureAlertsForTest } from "./turnFailureAlerts.js";
import type { UpstreamRetry } from "./upstreamRetries.js";
import { sendUserPush } from "./webPush.js";

type Message = { type: string; requestId?: string; ok?: boolean; data?: any };
const CAPACITY = "Selected model is at capacity. Please try a different model.";
const ACCOUNT = "acct-0831";
const ORIGINAL = "original secret task: migrate the invoices table";

/** Codex app-server stand-in: turn ids in order, turn/started after the reply, turn/interrupt ends the turn as "interrupted". */
class FakeBridge extends EventEmitter {
  parameters: Array<{ method: string; params: any }> = [];
  private nextTurn = 1;
  getPendingServerRequests() { return []; }
  count(method: string) { return this.parameters.filter(row => row.method === method).length; }
  notify(method: string, params: Record<string, unknown>) { this.emit("notification", { method, accountId: ACCOUNT, params }); }
  async request(method: string, params: any = {}) {
    this.parameters.push({ method, params });
    if (method === "thread/read") return { thread: { status: { type: "idle" } } };
    if (method === "thread/queue/list") return { data: [] };
    if (method === "thread/loaded/list") return { data: ["thread-a"] };
    if (method === "turn/start") {
      const id = `turn-${this.nextTurn++}`;
      setTimeout(() => this.notify("turn/started", { threadId: params.threadId, turn: { id } }), 0);
      return { turn: { id } };
    }
    if (method === "turn/interrupt") {
      setTimeout(() => this.notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } }), 5);
      return {};
    }
    return {};
  }
}

async function client(port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: createSessionCookie("admin") } });
  const messages: Message[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString())));
  await vi.waitFor(() => expect(messages.some(message => message.type === "hello")).toBe(true));
  return { socket, messages, send: (message: unknown) => socket.send(JSON.stringify(message)) };
}

async function setup(fastRetry: CapacityFastRetryOptions) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "socket-fast-retry-"));
  const store = new ProjectStore(path.join(temporary, "store.sqlite"));
  const project = store.createProject({ name: "test", rootPath: temporary, defaultModel: "gpt-6.1-sol", defaultReasoningEffort: "high" });
  store.registerThreadOwner({ threadId: "thread-a", userId: "admin", projectId: project.id, rootPath: temporary });
  const bridge = new FakeBridge();
  let onRetry: (retry: UpstreamRetry) => void = () => undefined;
  const monitor = { start: vi.fn(), stop: vi.fn() };
  const server = http.createServer();
  const wss = attachSocketServer(server, bridge as unknown as CodexBridge, store, undefined, {
    retryMonitor: callback => { onRetry = callback; return monitor; },
    fastRetry: { jitter: () => 0, ...fastRetry }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const page = await client((server.address() as { port: number }).port);
  page.send({ type: "turn.start", requestId: "original", projectId: project.id, threadId: "thread-a", prompt: ORIGINAL });
  await vi.waitFor(() => expect(page.messages.find(message => message.requestId === "original")?.ok).toBe(true));
  // turn/started reached the watchdog (it arrives after the start reply).
  await vi.waitFor(() => expect(page.messages.some(message => message.type === "codex.notification" && message.data?.method === "turn/started")).toBe(true));
  const capacity = (turnId: string): UpstreamRetry => ({ accountId: ACCOUNT, accountKind: "codex-account", turnId, kind: "sampling", retries: 1, maxRetries: 5, delayMs: 323_997, reason: CAPACITY, at: Date.now() });
  const close = async () => {
    page.socket.terminate();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
    store.close(); fs.rmSync(temporary, { recursive: true, force: true });
  };
  return { store, bridge, page, monitor, emitRetry: (retry: UpstreamRetry) => onRetry(retry), capacity, close };
}

const progressFor = (messages: Message[], turnId: string) => messages.filter(message => message.type === "turn.progress" && message.data?.turnId === turnId).map(message => message.data);

beforeEach(() => { diagnostics.clear(); resetTurnFailureAlertsForTest(); vi.mocked(sendUserPush).mockClear(); });

describe("socket capacity fast retry", () => {
  it("interrupts the parked turn and continues it in the same thread without alerts, recovery card or the original input", async () => {
    const h = await setup({ delaysMs: [40, 40, 40, 40] });
    try {
      expect(h.monitor.start).toHaveBeenCalledWith(expect.objectContaining({ activeAccounts: expect.any(Function) }));
      const activeAccounts = (h.monitor.start.mock.calls[0][0] as { activeAccounts: () => Iterable<string> }).activeAccounts;
      expect([...activeAccounts()]).toEqual([ACCOUNT]);

      h.emitRetry(h.capacity("turn-1"));
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-1")).toContainEqual(expect.objectContaining({ state: "upstream_retry", fastRetry: { attempt: 1, maxAttempts: 4 } })));
      const banner = progressFor(h.page.messages, "turn-1").find(data => data.fastRetry);
      expect(banner.message).toContain("上游容量不足，正在快速重试（第 1/4 次）");
      expect(banner.message).not.toMatch(/分钟后自动重试/);

      await vi.waitFor(() => expect(h.bridge.count("turn/start")).toBe(2));
      expect(h.bridge.parameters.find(row => row.method === "turn/interrupt")?.params).toEqual({ threadId: "thread-a", turnId: "turn-1" });
      const [original, continuation] = h.bridge.parameters.filter(row => row.method === "turn/start").map(row => row.params);
      expect(continuation).toMatchObject({ threadId: "thread-a", model: original.model, effort: original.effort, cwd: original.cwd, approvalPolicy: original.approvalPolicy });
      expect(continuation.input).toEqual([{ type: "text", text: FAST_RETRY_CONTINUATION, text_elements: [] }]);
      expect(JSON.stringify(continuation)).not.toContain(ORIGINAL);
      expect(JSON.stringify(original)).toContain(ORIGINAL);

      // The banner moves to the continuation and stays until the model answers.
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-2")).toContainEqual(expect.objectContaining({ state: "upstream_retry", fastRetry: { attempt: 1, maxAttempts: 4 } })));
      h.bridge.notify("item/agentMessage/delta", { threadId: "thread-a", turnId: "turn-2", itemId: "msg-1", delta: "继续处理" });
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-2").at(-1)).toMatchObject({ state: "active" }));

      // The pool's interrupt is not a stop: no recovery card, no stop record, no alert or push.
      const recoveries = h.page.messages.filter(message => message.type === "turn.recovery").map(message => message.data);
      expect(recoveries.some(state => state.error || state.interruption)).toBe(false);
      expect(h.store.getTurnRecoveryState("thread-a")).toMatchObject({ error: null, activeTurn: { id: "turn-2" } });
      expect(h.store.getTurnRecoveryState("thread-a")?.interruption).toBeUndefined();
      expect(h.store.getTurnRecoveryState("thread-a")?.stopRequestedTurnId).toBeUndefined();
      expect(diagnostics.recentAutoInterrupts()).toEqual([]);
      expect(diagnostics.recentTurnFailures()).toEqual([]);
      expect(sendUserPush).not.toHaveBeenCalled();
      expect(diagnostics.recentFastRetries()).toEqual([expect.objectContaining({ accountId: ACCOUNT, turnId: "turn-1", newTurnId: "turn-2", attempt: 1, outcome: "connected" })]);

      h.bridge.notify("turn/completed", { threadId: "thread-a", turn: { id: "turn-2", status: "completed" } });
      await vi.waitFor(() => expect(sendUserPush).toHaveBeenCalledWith(expect.anything(), "admin", expect.objectContaining({ type: "completed" })));
      expect(h.bridge.count("turn/start")).toBe(2);
    } finally { await h.close(); }
  }, 15_000);

  it("treats the user's stop during the wait as a stop and does not continue", async () => {
    const h = await setup({ delaysMs: [600] });
    try {
      h.emitRetry(h.capacity("turn-1"));
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-1").at(-1)?.fastRetry).toBeTruthy());
      h.page.send({ type: "turn.interrupt", requestId: "stop", threadId: "thread-a", turnId: "turn-1" });
      await vi.waitFor(() => expect(h.page.messages.find(message => message.requestId === "stop")?.ok).toBe(true));
      await vi.waitFor(() => expect(h.store.getTurnRecoveryState("thread-a")?.interruption?.source).toBe("user"));
      await new Promise(resolve => setTimeout(resolve, 900));
      expect(h.bridge.count("turn/interrupt")).toBe(1);
      expect(h.bridge.count("turn/start")).toBe(1);
      expect(diagnostics.recentFastRetries()).toEqual([]);
    } finally { await h.close(); }
  }, 15_000);

  it("keeps today's behaviour when CODEX_WEB_CAPACITY_FAST_RETRY=0", async () => {
    const h = await setup({ enabled: false, delaysMs: [20] });
    try {
      expect(h.monitor.start).toHaveBeenCalledWith(undefined);
      h.emitRetry(h.capacity("turn-1"));
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-1").at(-1)).toMatchObject({ state: "upstream_retry" }));
      const notice = progressFor(h.page.messages, "turn-1").at(-1);
      expect(notice.fastRetry).toBeUndefined();
      expect(notice.message).toMatch(/约 \d+ 分钟后自动重试/);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(h.bridge.count("turn/interrupt")).toBe(0);
      expect(h.bridge.count("turn/start")).toBe(1);
    } finally { await h.close(); }
  }, 15_000);
});

describe("socket stall continuation", () => {
  it("continues a turn the watchdog found silent instead of stopping it and asking for “继续”", async () => {
    vi.stubEnv("TURN_AUTO_INTERRUPT_MS", "1000");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const h = await setup({});
    try {
      vi.advanceTimersByTime(16_000); // one watchdog tick with turn-1 silent past the limit
      await vi.waitFor(() => expect(h.bridge.count("turn/start")).toBe(2));
      const banner = progressFor(h.page.messages, "turn-1").find(data => data.stallContinue);
      expect(banner).toMatchObject({ state: "upstream_retry", stallContinue: { attempt: 1, maxAttempts: 2 } });
      expect(banner.fastRetry).toBeUndefined();
      expect(banner.message).toContain("号池已自动中断并在当前会话继续（第 1/2 次）");
      const continuation = h.bridge.parameters.filter(row => row.method === "turn/start")[1].params;
      expect(continuation.input[0].text).toMatch(/^<codex_internal_retry>[\s\S]*没有任何进展[\s\S]*<\/codex_internal_retry>$/);
      expect(JSON.stringify(continuation)).not.toContain(ORIGINAL);
      await vi.waitFor(() => expect(progressFor(h.page.messages, "turn-2")).toContainEqual(expect.objectContaining({ stallContinue: { attempt: 1, maxAttempts: 2 } })));
      // Not a stop: no recovery card, no auto-interrupt alert or push.
      expect(h.store.getTurnRecoveryState("thread-a")?.interruption).toBeUndefined();
      expect(h.store.getTurnRecoveryState("thread-a")?.error ?? null).toBeNull();
      expect(diagnostics.recentAutoInterrupts()).toEqual([]);
      expect(vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed")).toEqual([]);
      expect(diagnostics.recentFastRetries()).toEqual([]);
    } finally { vi.useRealTimers(); vi.unstubAllEnvs(); await h.close(); }
  }, 15_000);

  it("runs “中断并继续” for the owner only after a real silence", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const h = await setup({});
    try {
      h.page.send({ type: "turn.stall.continue", requestId: "early", threadId: "thread-a", turnId: "turn-1" });
      await vi.waitFor(() => expect(h.page.messages.find(message => message.requestId === "early")).toBeTruthy());
      expect(h.page.messages.find(message => message.requestId === "early")).toMatchObject({ ok: false });
      expect(h.bridge.count("turn/interrupt")).toBe(0);

      h.page.send({ type: "turn.stall.continue", requestId: "stranger", threadId: "thread-b", turnId: "turn-1" });
      await vi.waitFor(() => expect(h.page.messages.find(message => message.requestId === "stranger")).toMatchObject({ ok: false }));

      vi.setSystemTime(Date.now() + 150_000); // moves the clock without firing the socket heartbeat
      h.page.send({ type: "turn.stall.continue", requestId: "press", threadId: "thread-a", turnId: "turn-1" });
      await vi.waitFor(() => expect(h.page.messages.find(message => message.requestId === "press")).toMatchObject({ ok: true }));
      await vi.waitFor(() => expect(h.bridge.count("turn/start")).toBe(2));
      const continuation = h.bridge.parameters.filter(row => row.method === "turn/start")[1].params;
      expect(continuation.input[0].text).toBe(stallContinuationText(150_000, "user"));
      expect(h.store.getTurnRecoveryState("thread-a")?.stopRequestedTurnId).toBeUndefined();
      expect(vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed")).toEqual([]);
    } finally { vi.useRealTimers(); await h.close(); }
  }, 15_000);
});
