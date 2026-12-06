import { EventEmitter } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBridge } from "./codexBridge.js";
import { ProjectStore } from "./db.js";
import { diagnostics } from "./diagnosticsRecorder.js";
import { attachSocketServer } from "./socket.js";
import { sendUserPush } from "./webPush.js";
vi.mock("./webPush.js", () => ({ sendUserPush: vi.fn().mockResolvedValue(undefined), pushPublicKey: vi.fn() }));

class FakeBridge extends EventEmitter {
  calls: Array<{ method: string; params: unknown }> = [];
  async request(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === "thread/queue/list") return { data: [] };
    return {};
  }
  getPendingServerRequests() { return []; }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  vi.mocked(sendUserPush).mockClear();
  diagnostics.clear();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "failure-push-"));
  const store = new ProjectStore(path.join(dir, "store.sqlite"));
  const project = store.createProject({ name: "test", rootPath: dir });
  store.registerThreadOwner({ threadId: "thread-a", userId: "admin", projectId: project.id, rootPath: dir });
  const bridge = new FakeBridge();
  const server = http.createServer();
  const wss = attachSocketServer(server, bridge as unknown as CodexBridge, store);
  cleanups.push(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  cleanups.push(() => new Promise<void>(resolve => wss.close(() => server.close(() => resolve()))));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { bridge, project };
}

const started = (turnId: string) => ({ method: "turn/started", accountId: "260831", params: { threadId: "thread-a", turnId, turn: { id: turnId } } });
const completed = (turnId: string, status: string, error?: unknown) => ({ method: "turn/completed", accountId: "260831", params: { threadId: "thread-a", turnId, turn: { id: turnId, status, error } } });
const CAP_TURN = "01a24646-2020-7102-9e9a-68b7001a3374"; // codex logs real turn UUIDs; the retry parser requires one

describe("turn failure push wiring", () => {
  it("notifies the owner once when a turn finally fails on an upstream error", async () => {
    const { bridge, project } = await setup();
    bridge.emit("notification", started("turn-1"));
    bridge.emit("notification", completed("turn-1", "failed", { message: "Selected model is at capacity. Please try a different model." }));
    await new Promise(resolve => setTimeout(resolve, 20));
    const failures = vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed");
    expect(failures).toHaveLength(1);
    expect(failures[0][1]).toBe("admin");
    expect(failures[0][2]).toMatchObject({ threadId: "thread-a", projectId: project.id, title: "上游容量不足，本轮失败" });

    // Ordinary completions and non-upstream failures do not produce failure notifications.
    bridge.emit("notification", started("turn-2"));
    bridge.emit("notification", completed("turn-2", "failed", { message: "prompt is too long" }));
    bridge.emit("notification", started("turn-3"));
    bridge.emit("notification", completed("turn-3", "interrupted"));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed")).toHaveLength(1);
  });

  it("notifies when the watchdog auto-interrupts a silent turn, without a second push on completion", async () => {
    vi.stubEnv("TURN_AUTO_INTERRUPT_MS", "1000");
    vi.stubEnv("CODEX_WEB_STALL_AUTO_CONTINUE", "0"); // the stop-and-ask path; automatic continuation: socketFastRetry.test.ts
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { bridge } = await setup();
    bridge.emit("notification", started("turn-w"));
    vi.advanceTimersByTime(16_000); // one watchdog tick (15 s) with the turn silent for longer than the limit
    expect(bridge.calls.some(call => call.method === "turn/interrupt" && (call.params as { turnId: string }).turnId === "turn-w")).toBe(true);
    const pushes = () => vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed");
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0][2]).toMatchObject({ threadId: "thread-a", title: "长时间无进展，已自动中断" });
    expect(diagnostics.recentAutoInterrupts()[0]).toMatchObject({ turnId: "turn-w", code: "stalled_turn", userId: "admin", accountId: "260831" });

    bridge.emit("notification", completed("turn-w", "interrupted"));
    vi.advanceTimersByTime(16_000);
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pushes()).toHaveLength(1);
  });

  it("names upstream capacity as the cause when codex logged capacity retries for the interrupted turn", async () => {
    // Account runtime log database, followed by the socket's UpstreamRetryMonitor (every 10 s).
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "failure-push-home-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const logs = new DatabaseSync(path.join(home, "logs_2.sqlite"));
    cleanups.push(() => logs.close());
    logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ts_nanos INTEGER NOT NULL DEFAULT 0, level TEXT NOT NULL, target TEXT NOT NULL, feedback_log_body TEXT)");
    const pool = path.join(home, "pool.json");
    fs.writeFileSync(pool, JSON.stringify({ accounts: [{ id: "260831", codexHome: home }] }));
    vi.stubEnv("CODEX_WEB_ACCOUNT_POOL_FILE", pool);
    vi.stubEnv("TURN_AUTO_INTERRUPT_MS", "20000");
    vi.stubEnv("TURN_UPSTREAM_RETRY_HARD_LIMIT_MS", "1");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { bridge } = await setup();
    bridge.emit("notification", started(CAP_TURN));
    vi.advanceTimersByTime(11_000); // first monitor poll opens the log database at its current end
    logs.prepare("INSERT INTO logs (ts, level, target, feedback_log_body) VALUES (?, 'WARN', 'codex_core::responses_retry', ?)").run(Math.floor(Date.now() / 1000),
      `session_loop{}: stream disconnected - retrying sampling request (2/5 in 310.5s)... turn_id=${CAP_TURN} retries=2 max_retries=5 sampling_error=Selected model is at capacity. Please try a different model.`);
    vi.advanceTimersByTime(20_000); // second poll records the retry, then the watchdog tick at 30 s interrupts
    const pushes = vi.mocked(sendUserPush).mock.calls.filter(call => call[2].type === "failed");
    expect(pushes).toHaveLength(1);
    expect(pushes[0][2]).toMatchObject({ threadId: "thread-a", title: "上游容量不足，已自动中断" });
    expect(diagnostics.recentUpstreamRetries()[0]).toMatchObject({ accountId: "260831", turnId: CAP_TURN, capacity: true, retries: 2, maxRetries: 5 });
    expect(diagnostics.recentAutoInterrupts()[0]).toMatchObject({ turnId: CAP_TURN, code: "upstream_capacity", upstreamRetry: "sampling 2/5" });
  });
});
