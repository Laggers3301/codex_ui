// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDiagnosticsButton, AdminDiagnosticsPanel, recentEvents, type AdminDiagnostics } from "./AdminDiagnosticsPanel";

const NOW = 1_800_000_000_000;
const counts = (capacity: number, success: number) => ({ capacity, otherRetry: 0, success });
const fixture: AdminDiagnostics = {
  generatedAt: NOW,
  process: { pid: 42, startedAt: NOW - 3_600_000, uptimeS: 3600, rssBytes: 512 * 1024 ** 2, heapUsedBytes: 100, nodeVersion: "v25" },
  thresholds: { loopStallMs: 500, slowSqlMs: 250 },
  eventLoop: { last1h: { count: 2, maxMs: 1800, lastAt: NOW - 60_000 }, last24h: { count: 9, maxMs: 4100, lastAt: NOW - 60_000 }, recent: [] },
  routes: {
    last1h: { since: NOW - 3_600_000, rows: [{ route: "GET /api/threads/:threadId", n: 120, err5xx: 1, totalS: 30, avgMs: 250, p50LeMs: 100, p95LeMs: 2000, maxMs: 4200 }] },
    last24h: { since: NOW - 86_400_000, rows: [{ route: "POST /api/turns", n: 900, err5xx: 0, totalS: 90, avgMs: 100, p50LeMs: 50, p95LeMs: 500, maxMs: 900 }] }
  },
  slowSql: {
    last1h: { total: 3, groups: [{ op: "all", sql: "SELECT * FROM timeline WHERE thread_id = ?", count: 3, maxMs: 1200, avgMs: 600, lastAt: NOW - 120_000 }] },
    last24h: { total: 3, groups: [] }
  },
  upstream: {
    refreshedAt: NOW - 10_000, scanning: false,
    accounts: [{ accountId: "260831", label: "260831", kind: "chatgpt", enabled: true, available: true, error: null, last15m: counts(5, 5), last1h: counts(8, 10), last24h: counts(33, 42),
      capacityRatio15m: 0.5, capacityRatio24h: 0.44, lastCapacityAt: NOW - 120_000, lastSuccessAt: NOW - 60_000, coverageFrom: NOW - 86_400_000, scannedAt: NOW - 10_000, complete: true }],
    recentRetries: [{ at: NOW - 300_000, accountId: "260831", turnId: "turn-r", kind: "sampling", retries: 1, maxRetries: 5, delayMs: 310_000, capacity: true }]
  },
  autoInterrupts: { last24hCount: 1, recent: [{ at: NOW - 60_000, userId: "gyj", accountId: "260831", threadId: "thread-aaaaaaaaaaaa", turnId: "turn-i", code: "upstream_capacity", silentForMs: 1_200_000, phase: "running", upstreamRetry: "sampling 2/5" }] },
  turnFailures: [{ at: NOW - 30_000, userId: "wxr", accountId: "260707", threadId: "thread-b", turnId: "turn-f", code: "model_overloaded", title: "上游容量不足，本轮失败" }],
  files: { sampledAt: NOW, disk: { path: "/data", totalBytes: 1024 ** 4, freeBytes: 200 * 1024 ** 3 }, data: [{ name: "codex-web.sqlite", path: "/data/codex-web.sqlite", bytes: 4.4 * 1024 ** 3, walBytes: 1024, modifiedAt: NOW }],
    accounts: [{ accountId: "260831", logsBytes: 76 * 1024 ** 2, logsWalBytes: 5 * 1024 ** 2, otherSqliteBytes: 1024 }] }
};

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });

it("orders auto-interrupts, final failures and retries into one event list", () => {
  expect(recentEvents(fixture).map(row => row.label)).toEqual(["上游容量不足，本轮失败", "自动中断：上游容量不足", "上游容量不足，等待重试"]);
});

it("renders every section from one diagnostics response and refreshes on demand", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: fixture }) });
  vi.stubGlobal("fetch", fetchMock);
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<AdminDiagnosticsPanel />));
    const text = node.textContent ?? "";
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/diagnostics", expect.objectContaining({ cache: "no-store" }));
    for (const expected of ["系统诊断", "2 次", "最长 1800 ms", "260831", "50%", "GET /api/threads/:threadId", "SELECT * FROM timeline", "自动中断：上游容量不足", "codex-web.sqlite", "4.4 GiB"]) {
      expect(text).toContain(expected);
    }
    await act(async () => (node.querySelector('button[aria-pressed="false"]') as HTMLButtonElement).click());
    expect(node.textContent).toContain("POST /api/turns");
    await act(async () => (node.querySelector('button[aria-label="刷新诊断数据"]') as HTMLButtonElement).click());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount()); node.remove();
  }
});

it("shows the capacity fast-retry success rate and lists each fast retry with its outcome", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const summary = { attempts: 4, connected: 2, capacityAgain: 1, failed: 0, other: 1, pending: 0, successRate: 0.667 };
  const withFast: AdminDiagnostics = { ...fixture, fastRetries: { enabled: true, last1h: summary, last24h: { ...summary, attempts: 9, connected: 6, capacityAgain: 3, successRate: 0.667 },
    recent: [{ at: NOW - 10_000, accountId: "260707", userId: "gyj", threadId: "thread-q", turnId: "turn-q", attempt: 2, maxAttempts: 4, waitMs: 10_000, serverDelayMs: 323_997, outcome: "connected", newTurnId: "turn-q2" }] } };
  expect(recentEvents(withFast)[0]).toMatchObject({ label: "快速重试 2/4：已接上", tone: "ok", accountId: "260707", session: "thread-q / turn-q → turn-q2" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: withFast }) }));
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<AdminDiagnosticsPanel />));
    const tile = [...node.querySelectorAll(".adminDiagTile")].find(element => element.textContent?.includes("快速重试成功率"));
    expect(tile?.textContent).toContain("67%");
    expect(tile?.textContent).toContain("接上 2/3 · 再次容量不足 1");
    expect(node.textContent).toContain("快速重试 2/4：已接上");
  } finally {
    await act(async () => root.unmount()); node.remove();
  }
});

it("compares same-account and switched fast retries for 24 hours and 7 days", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const summary = { attempts: 0, connected: 0, capacityAgain: 0, failed: 0, other: 0, pending: 0, successRate: null };
  const usage = { requests: 1, inputTokens: 1000, cachedInputTokens: 900, cacheHitRate: 0.9 };
  const window = (sameConnected: number) => ({ same: { attempts: 4, connected: sameConnected, capacityAgain: 4 - sameConnected, failed: 0, other: 0, successRate: sameConnected / 4 },
    switched: { attempts: 2, connected: 1, capacityAgain: 1, failed: 0, other: 0, successRate: 0.5 }, switches: 2, unavailable: 1,
    firstUsage: { same: usage, switched: { ...usage, cachedInputTokens: 0, cacheHitRate: 0 } } });
  const data: AdminDiagnostics = { ...fixture, fastRetries: { enabled: true, last1h: summary, last24h: summary, failoverEnabled: true,
    recent: [{ at: NOW - 5_000, accountId: "260831", userId: "gyj", threadId: "t", turnId: "u", attempt: 4, maxAttempts: 4, waitMs: 40_000, serverDelayMs: 300_000, outcome: "connected", switch: "switched", targetAccountId: "261125" }],
    byAccountSwitch: { last24h: window(1), last7d: window(3) } } };
  expect(recentEvents(data)[0].label).toBe("快速重试 4/4（换到 261125）：已接上");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) }));
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<AdminDiagnosticsPanel />));
    const rows = [...node.querySelectorAll(".adminDiagCard.retrySwitch tbody tr")].map(row => row.textContent);
    expect(rows).toEqual(["近 24 小时25%（1/4）50%（1/2）2190% / 0%", "近 7 天75%（3/4）50%（1/2）2190% / 0%"]);
  } finally {
    await act(async () => root.unmount()); node.remove();
  }
});

it("shows the server's refusal and hides the menu entry for non-administrators", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({ error: "仅管理员可以查看系统诊断。" }) }));
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<><AdminDiagnosticsButton userId="lzc" onClick={() => {}} /><AdminDiagnosticsPanel /></>));
    expect(node.querySelector(".adminDiagnosticsButton")).toBeNull();
    expect(node.querySelector('[role="alert"]')?.textContent).toContain("仅管理员");
    await act(async () => root.render(<AdminDiagnosticsButton userId="gyj" onClick={() => {}} />));
    expect(node.querySelector(".adminDiagnosticsButton")?.textContent).toBe("系统诊断");
  } finally {
    await act(async () => root.unmount()); node.remove();
  }
});
