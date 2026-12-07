import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "./appErrors.js";
import { createSessionCookie } from "./auth.js";
import { serverConfig } from "./config.js";
import type { ProjectStore } from "./db.js";
import { collectFileSizes, registerAdminDiagnosticsRoutes } from "./adminDiagnostics.js";
import { DiagnosticsRecorder, normalizeSql } from "./diagnosticsRecorder.js";
import { drainRouteStats, recordRouteTiming, resetRouteStatsForTest, snapshotRouteStats } from "./requestLogging.js";
import { reportAutoInterrupt } from "./turnFailureAlerts.js";
import { UpstreamHealthScanner } from "./upstreamHealth.js";
import { recordUpstreamRetry } from "./upstreamRetries.js";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

describe("route statistics snapshot", () => {
  beforeEach(() => resetRouteStatsForTest(T0));

  it("reads 1 h / 24 h figures without resetting the counters that drain logs", () => {
    for (let index = 0; index < 19; index += 1) recordRouteTiming("GET", "/api/threads/:threadId", 200, 30);
    recordRouteTiming("GET", "/api/threads/:threadId", 500, 4_200);
    const first = snapshotRouteStats(60 * MIN, 40, T0 + MIN);
    expect(snapshotRouteStats(60 * MIN, 40, T0 + MIN)).toEqual(first); // read-only
    expect(first.rows[0]).toMatchObject({ route: "GET /api/threads/:threadId", n: 20, err5xx: 1, p50LeMs: 50, p95LeMs: 50, maxMs: 4200 });

    const drained = drainRouteStats(40, T0 + 15 * MIN); // the existing 15-minute log summary still works
    expect(drained[0]).toMatchObject({ route: "GET /api/threads/:threadId", n: 20 });
    expect(drained[0]).not.toHaveProperty("avgMs");
    expect(drainRouteStats(40, T0 + 16 * MIN)).toEqual([]);

    recordRouteTiming("POST", "/api/turns", 200, 12);
    const hour = snapshotRouteStats(60 * MIN, 40, T0 + 20 * MIN);
    expect(hour.since).toBe(T0);
    expect(hour.rows.map(row => [row.route, row.n])).toEqual([["GET /api/threads/:threadId", 20], ["POST /api/turns", 1]]);
    expect(hour.rows[1].p95LeMs).toBe(12); // bucket bound clamped to the observed maximum

    // Two hours later the drained window has left the 1 h view but stays in the 24 h view.
    expect(snapshotRouteStats(60 * MIN, 40, T0 + 135 * MIN).rows.map(row => row.route)).toEqual(["POST /api/turns"]);
    expect(snapshotRouteStats(24 * 60 * MIN, 40, T0 + 135 * MIN).rows).toHaveLength(2);
  });

  it("keeps at most 24 hours of drained windows", () => {
    recordRouteTiming("GET", "/old", 200, 5);
    drainRouteStats(40, T0 + 15 * MIN);
    for (let hour = 1; hour <= 25; hour += 1) {
      recordRouteTiming("GET", "/new", 200, 5);
      drainRouteStats(40, T0 + hour * 60 * MIN + 15 * MIN);
    }
    // Asks for more than is kept: windows that ended over 24 h before the last drain (the "/old" one) are gone.
    const day = snapshotRouteStats(48 * 60 * MIN, 40, T0 + 25 * 60 * MIN + 16 * MIN);
    expect(day.rows.map(row => [row.route, row.n])).toEqual([["GET /new", 25]]);
  });
});

describe("diagnostics recorder", () => {
  it("records stall and slow-sql log lines and ignores everything else", () => {
    const recorder = new DiagnosticsRecorder(T0);
    recorder.recordLogLine(JSON.stringify({ event: "event-loop-stall", maxMs: 820, p99Ms: 300, windowMs: 10_000 }), T0 - 3 * 60 * MIN);
    recorder.recordLogLine(JSON.stringify({ event: "event-loop-stall", maxMs: 640, p99Ms: 200, windowMs: 10_000 }), T0 - 5 * MIN);
    recorder.recordLogLine("not json", T0);
    recorder.recordLogLine(JSON.stringify({ event: "something-else" }), T0);
    recorder.recordLogLine(JSON.stringify({ event: "slow-sql", op: "all", ms: 900, sql: "SELECT * FROM t WHERE id = 12 AND name = 'a'" }), T0 - MIN);
    recorder.recordLogLine(JSON.stringify({ event: "slow-sql", op: "all", ms: 300, sql: "SELECT * FROM t WHERE id = 99 AND name = 'it''s'" }), T0 - 2 * MIN);
    recorder.recordLogLine(JSON.stringify({ event: "slow-sql", op: "run", ms: 400, sql: "DELETE FROM x WHERE id IN (1, 2, 3)" }), T0 - 2 * 60 * MIN);
    expect(recorder.stallSummary(60 * MIN, T0)).toEqual({ count: 1, maxMs: 640, lastAt: T0 - 5 * MIN });
    expect(recorder.stallSummary(24 * 60 * MIN, T0)).toMatchObject({ count: 2, maxMs: 820 });
    const hour = recorder.slowSqlGroups(60 * MIN, 20, T0);
    expect(hour.total).toBe(2);
    expect(hour.groups).toEqual([{ op: "all", sql: "SELECT * FROM t WHERE id = ? AND name = ?", count: 2, maxMs: 900, avgMs: 600, lastAt: T0 - MIN }]);
    expect(recorder.slowSqlGroups(24 * 60 * MIN, 20, T0).groups.map(group => group.sql)).toContain("DELETE FROM x WHERE id IN (?…)");
  });

  it("drops entries older than 24 hours", () => {
    const recorder = new DiagnosticsRecorder(T0);
    recorder.recordLogLine(JSON.stringify({ event: "event-loop-stall", maxMs: 900, p99Ms: 1 }), T0);
    recorder.recordLogLine(JSON.stringify({ event: "event-loop-stall", maxMs: 700, p99Ms: 1 }), T0 + 25 * 60 * MIN);
    expect(recorder.recentStalls()).toEqual([{ at: T0 + 25 * 60 * MIN, maxMs: 700, p99Ms: 1 }]);
  });

  it("normalizes literals in SQL text", () => {
    expect(normalizeSql("SELECT  a\n FROM logs_2 WHERE ts > 17 AND x = 'y' LIMIT 200")).toBe("SELECT a FROM logs_2 WHERE ts > ? AND x = ? LIMIT ?");
  });

  it("keeps upstream retries without their reason text and auto-interrupts with their cause", () => {
    const recorder = new DiagnosticsRecorder(T0);
    recordUpstreamRetry({ accountId: "260831", turnId: "turn-1", kind: "sampling", retries: 1, maxRetries: 5, delayMs: 300_000, reason: "Selected model is at capacity. secret", at: T0 }, recorder);
    expect(recorder.recentUpstreamRetries()).toEqual([{ at: T0, accountId: "260831", turnId: "turn-1", kind: "sampling", retries: 1, maxRetries: 5, delayMs: 300_000, capacity: true }]);
    reportAutoInterrupt({} as ProjectStore, { userId: "u", accountId: "260831", threadId: "th", turnId: "turn-1", silentForMs: 700_000, phase: "running", upstreamRetry: "sampling 1/5" },
      new AppError("upstream_capacity", "容量不足"), { recorder, now: T0 + MIN });
    expect(recorder.recentAutoInterrupts()).toEqual([expect.objectContaining({ at: T0 + MIN, code: "upstream_capacity", userId: "u", threadId: "th", turnId: "turn-1", silentForMs: 700_000 })]);
    expect(recorder.autoInterruptCount(24 * 60 * MIN, T0 + MIN)).toBe(1);
  });

  it("summarizes capacity fast retries; stops and turns that finished on their own do not count against the rate", () => {
    const recorder = new DiagnosticsRecorder(T0);
    recorder.recordFastRetry({ at: T0 - 2 * 60 * MIN, accountId: "260831", userId: "u", threadId: "th", turnId: "old", attempt: 1, maxAttempts: 4, waitMs: 3_000, serverDelayMs: null, outcome: "connected" });
    const outcomes = ["connected", "connected", "capacity_again", "start_failed", "stopped", "pending"] as const;
    outcomes.forEach((outcome, index) => recorder.recordFastRetry({ at: T0 + index * MIN, accountId: "260831", userId: "u", threadId: "th", turnId: `turn-${index}`,
      attempt: 1, maxAttempts: 4, waitMs: 3_000, serverDelayMs: 300_000, outcome }));
    const now = T0 + 10 * MIN;
    expect(recorder.fastRetrySummary(60 * MIN, now)).toEqual({ attempts: 6, connected: 2, capacityAgain: 1, failed: 1, other: 1, pending: 1, successRate: 0.5 });
    expect(recorder.fastRetrySummary(24 * 60 * MIN, now)).toMatchObject({ attempts: 7, connected: 3, successRate: 0.6 });
    expect(new DiagnosticsRecorder(T0).fastRetrySummary(60 * MIN, now).successRate).toBeNull();
    expect(recorder.recentFastRetries(2).map(event => event.turnId)).toEqual(["turn-5", "turn-4"]);
  });
});

describe("admin diagnostics route", () => {
  const prior = { authMode: serverConfig.authMode };
  let root: string;
  let app: ReturnType<typeof Fastify>;
  const cookie = (user: string) => createSessionCookie(user).split(";", 1)[0];

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "admin-diagnostics-"));
    serverConfig.authMode = "member";
    resetRouteStatsForTest(Date.now());
    fs.writeFileSync(path.join(root, "codex-web.sqlite"), Buffer.alloc(4096));
    fs.writeFileSync(path.join(root, "codex-web.sqlite-wal"), Buffer.alloc(1024));
    fs.writeFileSync(path.join(root, "notes.txt"), "ignored");
    fs.mkdirSync(path.join(root, "home"));
    fs.writeFileSync(path.join(root, "home", "logs_2.sqlite"), Buffer.alloc(2048));
    fs.writeFileSync(path.join(root, "home", "state_5.sqlite"), Buffer.alloc(512));
    fs.writeFileSync(path.join(root, "pool.json"), JSON.stringify({ accounts: [{ id: "acc", codexHome: path.join(root, "home") }] }));
    const recorder = new DiagnosticsRecorder();
    recorder.recordLogLine(JSON.stringify({ event: "event-loop-stall", maxMs: 1500, p99Ms: 40 }));
    recorder.recordLogLine(JSON.stringify({ event: "slow-sql", op: "get", ms: 700, sql: "SELECT 1" }));
    recordRouteTiming("GET", "/api/threads", 200, 80);
    app = Fastify();
    registerAdminDiagnosticsRoutes(app, { dataDir: root, poolFile: path.join(root, "pool.json"), recorder, scanner: new UpstreamHealthScanner({ poolFile: path.join(root, "pool.json") }) });
  });
  afterEach(async () => {
    await app.close();
    Object.assign(serverConfig, prior);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is limited to web administrators", async () => {
    expect((await app.inject({ method: "GET", url: "/api/admin/diagnostics" })).statusCode).toBe(401);
    for (const user of ["lzc", "admin", "newuser"]) {
      const response = await app.inject({ method: "GET", url: "/api/admin/diagnostics", headers: { cookie: cookie(user), "x-codex-web-user-id": "gyj" } });
      expect(response.statusCode).toBe(403);
    }
    const response = await app.inject({ method: "GET", url: "/api/admin/diagnostics", headers: { cookie: cookie("gyj") } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
  });

  it("returns every diagnostics section in one response", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/diagnostics", headers: { cookie: cookie("wxr") } });
    const { data } = response.json();
    expect(data.eventLoop.last1h).toMatchObject({ count: 1, maxMs: 1500 });
    expect(data.routes.last1h.rows[0]).toMatchObject({ route: "GET /api/threads", n: 1 });
    expect(data.slowSql.last24h.groups[0]).toMatchObject({ op: "get", sql: "SELECT ?", count: 1 });
    expect(data.upstream.accounts[0]).toMatchObject({ accountId: "acc", available: false, capacityRatio15m: null });
    expect(data.autoInterrupts).toEqual({ last24hCount: 0, recent: [] });
    expect(data.fastRetries).toMatchObject({ enabled: true, last1h: { attempts: 0, successRate: null }, last24h: { attempts: 0 }, recent: [] });
    expect(data.files.data).toEqual([expect.objectContaining({ name: "codex-web.sqlite", bytes: 4096, walBytes: 1024 })]);
    expect(data.files.accounts).toEqual([{ accountId: "acc", logsBytes: 2048, logsWalBytes: 0, otherSqliteBytes: 512 }]);
    expect(data.process.pid).toBe(process.pid);
  });

  it("compares same-account and switched fast retries over 24 hours and 7 days from the durable log", async () => {
    const now = Date.now();
    const line = (hoursAgo: number, swap: "same" | "switched", outcome: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "fast_retry", at: now - hoursAgo * 3_600_000,
      resolvedAt: now, threadId: "t", turnId: "u", userId: "gyj", accountId: "a", attempt: 4, maxAttempts: 4, switch: swap, outcome, waitMs: 40_000, serverDelayMs: 300_000, ...extra });
    fs.writeFileSync(path.join(root, "capacity-retries.jsonl"), [
      line(1, "same", "connected"), line(2, "same", "capacity_again"), line(3, "switched", "connected", { targetAccountId: "b", switchReason: "consecutive_failures" }),
      line(4, "same", "capacity_again", { failover: "unavailable" }), line(50, "switched", "capacity_again"), line(24 * 9, "same", "connected"),
      JSON.stringify({ type: "first_usage", at: now - 3_600_000, threadId: "t", turnId: "v", accountId: "b", attempt: 4, switch: "switched", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 5 })
    ].join("\n") + "\n");
    const { data } = (await app.inject({ method: "GET", url: "/api/admin/diagnostics", headers: { cookie: cookie("wxr") } })).json();
    expect(data.fastRetries.failoverEnabled).toBe(false);
    expect(data.fastRetries.byAccountSwitch.last24h).toMatchObject({ switches: 1, unavailable: 1,
      same: { attempts: 3, connected: 1, capacityAgain: 2, successRate: 0.333 }, switched: { attempts: 1, connected: 1, successRate: 1 },
      firstUsage: { switched: { requests: 1, inputTokens: 1000, cacheHitRate: 0 } } });
    expect(data.fastRetries.byAccountSwitch.last7d).toMatchObject({ switches: 2, same: { attempts: 3 }, switched: { attempts: 2, successRate: 0.5 } });
  });

  it("answers within the scan wait while a long upstream scan continues in the background", async () => {
    const slow = Fastify();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scanner = new UpstreamHealthScanner({ accounts: () => [{ id: "slow", codexHome: path.join(root, "home") }], yieldFn: () => gate });
    registerAdminDiagnosticsRoutes(slow, { dataDir: root, recorder: new DiagnosticsRecorder(), scanner, scanWaitMs: 50 });
    try {
      const started = Date.now();
      const response = await slow.inject({ method: "GET", url: "/api/admin/diagnostics", headers: { cookie: cookie("gyj") } });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(response.json().data.upstream.scanning).toBe(true);
    } finally {
      release();
      await slow.close();
    }
  });

  it("collects file sizes without failing on missing directories", async () => {
    const report = await collectFileSizes(path.join(root, "missing"), [{ id: "x", codexHome: path.join(root, "nope") }], T0);
    expect(report).toMatchObject({ sampledAt: T0, data: [], accounts: [{ accountId: "x", logsBytes: 0, logsWalBytes: 0, otherSqliteBytes: 0 }] });
  });
});
