import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBridge } from "./codexBridge.js";
import { AccountPoolBridge } from "./accountPoolBridge.js";
import { guardCommand, guardMatcher } from "../scripts/install-subagent-history-guard.mjs";

/** Minimal app-server double: account reads are scripted per test, everything else succeeds. */
class AccountBridge extends EventEmitter {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  stopped = false;
  delayMs = 0;
  accountRead: () => unknown = () => ({ account: { type: "chatgpt", planType: "pro" } });
  limitsRead: () => unknown = () => ({ rateLimits: { limitId: "codex", primary: { usedPercent: 25, windowDurationMins: 10_080 } } });
  async start(): Promise<void> { this.stopped = false; }
  stop(): void { this.stopped = true; }
  async stopAndWait(): Promise<void> { this.stopped = true; }
  notify(): void {}
  getPendingServerRequests(): [] { return []; }
  respondToServerRequest(): void {}
  rejectServerRequest(): void {}
  getMemoryHeadroom(): number { return 64 * 1024 ** 3; }
  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (this.delayMs && method.startsWith("account/")) await new Promise(resolve => setTimeout(resolve, this.delayMs));
    if (method === "account/read") return this.accountRead();
    if (method === "account/rateLimits/read") return this.limitsRead();
    if (method === "account/usage/read") return { summary: { lifetimeTokens: 1 } };
    if (method === "hooks/list") {
      const home = (params as { cwds: string[] }).cwds[0];
      return { data: [{ hooks: [{ key: "fixture-guard", currentHash: "fixture-hash", sourcePath: path.join(home, "hooks.json"), eventName: "preToolUse", matcher: guardMatcher, command: guardCommand }] }] };
    }
    if (method === "thread/start") return { thread: { id: "new-thread" } };
    if (method === "thread/fork") return { thread: { id: "forked-thread" } };
    return {};
  }
  count(method: string): number { return this.requests.filter(request => request.method === method).length; }
}


function fixture(ids: string[], options: { stateFile?: object; logout?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pool-account-health-"));
  const homes = Object.fromEntries(ids.map(id => { const home = path.join(root, id); fs.mkdirSync(home); return [id, home]; }));
  if (options.stateFile) fs.writeFileSync(path.join(root, "state.json"), JSON.stringify(options.stateFile));
  const bridges = Object.fromEntries(ids.map(id => [id, new AccountBridge()]));
  const make = () => new AccountPoolBridge({
    accounts: ids.map(id => ({ id, label: id, codexHome: homes[id], logoutOnQuotaExhaustion: options.logout?.includes(id) })),
    stateFile: "state.json"
  }, root, (_home, id) => bridges[id] as unknown as CodexBridge);
  return { root, homes, bridges, make, state: () => JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

afterEach(() => { vi.useRealTimers(); });

describe("account-pool read path (G)", () => {
  const percentile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];
  /** Real-time polling (only Date is faked in these tests). */
  const until = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5000) => {
    const deadline = performance.now() + timeoutMs;
    while (!await condition()) {
      if (performance.now() > deadline) throw new Error("condition not reached");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  it("answers from the snapshot, refreshes in the background once per account per 60 s and merges concurrent refreshes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    const f = fixture(["a", "b", "c", "d", "e"]);
    for (const bridge of Object.values(f.bridges)) bridge.delayMs = 300;
    const pool = f.make();
    try {
      // Cold start: nothing to show yet, so the first read waits once.
      await pool.readAccountPool("cached");
      const reads = () => Object.values(f.bridges).reduce((sum, bridge) => sum + bridge.count("account/read"), 0);
      expect(reads()).toBe(5);
      // Inside 60 s of that read, refresh=true does not reach upstream again.
      expect((await pool.readAccountPool("refresh")).refreshing).toBe(false);
      expect(reads()).toBe(5);

      vi.setSystemTime(Date.now() + 61_000);
      const startedAt = performance.now();
      const results = await Promise.all(Array.from({ length: 20 }, () => pool.readAccountPool("refresh")));
      expect(performance.now() - startedAt).toBeLessThan(100);
      expect(results.every(result => result.refreshing)).toBe(true);
      expect(results[0].accounts.every(account => account.refreshing && account.lastCheckedAt)).toBe(true);
      // Twenty concurrent refresh=true requests share one background batch.
      await until(async () => !(await pool.readAccountPool("cached")).refreshing);
      expect(reads()).toBe(10);
      expect((await pool.readAccountPool("cached")).accounts.every(account => !account.refreshing)).toBe(true);

      // Inside the 60 s window an explicit refresh is answered from the snapshot only.
      const again = await pool.readAccountPool("refresh");
      expect(again.refreshing).toBe(false);
      expect(reads()).toBe(10);
    } finally { pool.stop(); f.cleanup(); }
  });

  it("measures refresh=true latency against the previous awaited refresh with a slow upstream", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    const f = fixture(["a", "b", "c", "d", "e"]);
    for (const bridge of Object.values(f.bridges)) bridge.delayMs = 400;
    const pool = f.make();
    try {
      await pool.refreshAccountData(true);
      const before: number[] = [], after: number[] = [];
      for (let i = 0; i < 4; i++) {
        // Previous route: refreshAccountData(true) once the 30 s shared cooldown had passed.
        (pool as unknown as { accountRefreshCompletedAt: number }).accountRefreshCompletedAt = 0;
        const start = performance.now(); await pool.refreshAccountData(true); before.push(performance.now() - start);
      }
      // New route: the first request past the 60 s window starts the background re-read, the
      // others are answered from the snapshot (and join that one refresh).
      vi.setSystemTime(Date.now() + 61_000);
      for (let i = 0; i < 40; i++) {
        const start = performance.now(); await pool.readAccountPool("refresh"); after.push(performance.now() - start);
      }
      await until(async () => !(await pool.readAccountPool("cached")).refreshing);
      console.info("account-pool refresh=true latency (ms, 5 accounts, 3 reads x 400 ms upstream)", {
        before: { p50: Math.round(percentile(before, 0.5)), p90: Math.round(percentile(before, 0.9)) },
        after: { p50: Math.round(percentile(after, 0.5) * 100) / 100, p90: Math.round(percentile(after, 0.9) * 100) / 100 }
      });
      expect(percentile(before, 0.5)).toBeGreaterThanOrEqual(700);
      expect(percentile(after, 0.5)).toBeLessThan(100);
    } finally { pool.stop(); f.cleanup(); }
  }, 20_000);
});
