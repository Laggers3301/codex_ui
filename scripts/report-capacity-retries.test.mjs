// node --test scripts/report-capacity-retries.test.mjs   (writes only below os.tmpdir())
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, parseArgs, readRecords, summarize, wilson } from "./report-capacity-retries.mjs";

const retry = (at, extra) => ({ type: "fast_retry", at, resolvedAt: at, threadId: "t", turnId: "u", userId: "gyj", accountId: "260831", attempt: 1, maxAttempts: 4,
  switch: "same", outcome: "connected", waitMs: 3000, serverDelayMs: 300000, ...extra });

test("splits same-account and switched retries with outcomes, attempts, accounts, reasons and first-request cache hits", () => {
  const summary = summarize([
    retry(1, {}), retry(2, { outcome: "capacity_again" }), retry(3, { attempt: 4, outcome: "capacity_again", failover: "unavailable" }),
    retry(4, { attempt: 4, switch: "switched", targetAccountId: "261125", switchReason: "consecutive_failures" }),
    retry(5, { attempt: 2, switch: "switched", switchReason: "account_evidence", outcome: "failed" }),
    retry(6, { outcome: "stopped" }),
    { type: "first_usage", at: 7, switch: "switched", inputTokens: 147000, cachedInputTokens: 0 },
    { type: "first_usage", at: 8, switch: "same", inputTokens: 100000, cachedInputTokens: 90000 }
  ]);
  assert.deepEqual([summary.same.attempts, summary.same.connected, summary.same.capacityAgain, summary.same.other, summary.same.decided], [4, 1, 2, 1, 3]);
  assert.equal(summary.same.successRate, 1 / 3);
  assert.deepEqual([summary.switched.attempts, summary.switched.connected, summary.switched.failed], [2, 1, 1]);
  assert.equal(summary.switches, 2);
  assert.equal(summary.unavailable, 1);
  assert.deepEqual(summary.byAttempt.map(entry => `${entry.attempt}:${entry.switch}:${entry.attempts}`), ["1:same:3", "2:switched:1", "4:same:1", "4:switched:1"]);
  assert.deepEqual(summary.byReason.map(entry => entry.reason).sort(), ["account_evidence", "consecutive_failures"]);
  assert.equal(summary.firstUsage.switched.cacheHitRate, 0);
  assert.equal(summary.firstUsage.same.cacheHitRate, 0.9);
  const text = formatReport(summary, { days: 7, file: "x", records: 8 });
  assert.match(text, /同账号重试/);
  assert.match(text, /换号 2 次；应换号但无可用账号 1 次/);
});

test("reads the current file and its rotations inside the window", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-report-"));
  try {
    const file = path.join(directory, "capacity-retries.jsonl");
    fs.writeFileSync(`${file}.2`, `${JSON.stringify(retry(10, {}))}\n`);
    fs.writeFileSync(`${file}.1`, `${JSON.stringify(retry(20, {}))}\n{"torn`);
    fs.writeFileSync(file, `${JSON.stringify(retry(30, {}))}\n`);
    assert.deepEqual(readRecords(file, 15).map(record => record.at), [20, 30]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("parses arguments and computes Wilson intervals", () => {
  assert.deepEqual(parseArgs(["--days", "1", "--json"]), { days: 1, file: null, json: true });
  assert.throws(() => parseArgs(["--days", "0"]));
  assert.equal(wilson(0, 0), null);
  const [low, high] = wilson(5, 10);
  assert.ok(low > 0.23 && low < 0.24 && high > 0.76 && high < 0.77);
});
