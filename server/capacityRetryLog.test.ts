import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CapacityRetryLog, lastRequestUsage, readCapacityRetryLog, summarizeCapacityRetries, type CapacityRetryRecord } from "./capacityRetryLog.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-retry-log-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const record = (at: number, overrides: Partial<CapacityRetryRecord> = {}): CapacityRetryRecord => ({ type: "fast_retry", at, resolvedAt: at + 1, threadId: "t", turnId: "u", userId: "gyj",
  accountId: "a", attempt: 1, maxAttempts: 4, switch: "same", outcome: "connected", waitMs: 3_000, serverDelayMs: 300_000, ...overrides });

describe("capacity retry log", () => {
  it("appends JSON lines and rotates at the size limit, keeping five files", () => {
    const file = path.join(root, "nested", "capacity-retries.jsonl");
    const log = new CapacityRetryLog(file, 400, 5);
    for (let index = 0; index < 40; index += 1) log.append(record(index));
    const names = fs.readdirSync(path.dirname(file)).sort();
    expect(names).toEqual(["capacity-retries.jsonl", "capacity-retries.jsonl.1", "capacity-retries.jsonl.2", "capacity-retries.jsonl.3", "capacity-retries.jsonl.4"]);
    for (const name of names) expect(fs.statSync(path.join(path.dirname(file), name)).size).toBeLessThanOrEqual(400);
    const all = readCapacityRetryLog(file, 0);
    expect(all.at(-1)).toMatchObject({ at: 39 });
    expect(all.map(entry => entry.at)).toEqual([...all.map(entry => entry.at)].sort((left, right) => left - right)); // oldest first
    expect(all.length).toBeLessThan(40); // the oldest file was dropped
  });

  it("reads only records inside the window and skips torn lines", () => {
    const file = path.join(root, "capacity-retries.jsonl");
    fs.writeFileSync(file, `${JSON.stringify(record(100))}\n${JSON.stringify(record(200))}\n{"type":"fast_re`);
    expect(readCapacityRetryLog(file, 150).map(entry => entry.at)).toEqual([200]);
  });

  it("summarises same-account against switched retries, switches, unavailable switches and first-request cache hits", () => {
    const summary = summarizeCapacityRetries([
      record(10, { outcome: "connected" }), record(11, { outcome: "capacity_again" }), record(12, { outcome: "stopped" }),
      record(13, { switch: "switched", targetAccountId: "b", outcome: "connected" }), record(14, { switch: "switched", outcome: "failed" }),
      record(15, { outcome: "capacity_again", failover: "unavailable" }), record(1, { outcome: "connected" }),
      { type: "first_usage", at: 20, threadId: "t", turnId: "v", accountId: "a", attempt: 1, switch: "same", inputTokens: 1000, cachedInputTokens: 900, outputTokens: 10 },
      { type: "first_usage", at: 21, threadId: "t", turnId: "w", accountId: "b", attempt: 4, switch: "switched", inputTokens: 1000, cachedInputTokens: 0, outputTokens: 10 }
    ], 5);
    expect(summary.same).toEqual({ attempts: 4, connected: 1, capacityAgain: 2, failed: 0, other: 1, successRate: 0.333 });
    expect(summary.switched).toEqual({ attempts: 2, connected: 1, capacityAgain: 0, failed: 1, other: 0, successRate: 0.5 });
    expect(summary.switches).toBe(2);
    expect(summary.unavailable).toBe(1);
    expect(summary.firstUsage).toEqual({ same: { requests: 1, inputTokens: 1000, cachedInputTokens: 900, cacheHitRate: 0.9 }, switched: { requests: 1, inputTokens: 1000, cachedInputTokens: 0, cacheHitRate: 0 } });
  });

  it("reads the last request's usage from a token usage notification", () => {
    expect(lastRequestUsage({ threadId: "t", turnId: "u", tokenUsage: { total: { inputTokens: 9 }, last: { inputTokens: 147_000, cachedInputTokens: 0, outputTokens: 12 } } }))
      .toEqual({ inputTokens: 147_000, cachedInputTokens: 0, outputTokens: 12 });
    expect(lastRequestUsage({ info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 8 } } })).toEqual({ inputTokens: 10, cachedInputTokens: 8, outputTokens: null });
    expect(lastRequestUsage({ tokenUsage: {} })).toBeNull();
  });
});
