import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseRetryLog, upstreamRetryMessage, UpstreamRetryMonitor, type UpstreamRetry } from "./upstreamRetries.js";

const span = 'session_loop{thread_id=923c9ddf-8aa7-4509-a29a-6ea3798a2cf8}:submission_dispatch{codex.op="turn_input"}: ';

test("parses sampling retry with delay", () => {
  const r = parseRetryLog(span + "stream disconnected - retrying sampling request (1/5 in 323.996963649s)... turn_id=01a24062-1644-7c23-9e2c-88d5d7a7d8dd retries=1 max_retries=5 sampling_error=Selected model is at capacity. Please try a different model.", "260831", 1000);
  assert.ok(r);
  assert.equal(r.kind, "sampling");
  assert.equal(r.turnId, "01a24062-1644-7c23-9e2c-88d5d7a7d8dd");
  assert.equal(r.retries, 1); assert.equal(r.maxRetries, 5);
  assert.equal(r.delayMs, 323997);
  assert.match(r.reason, /at capacity/);
  assert.match(upstreamRetryMessage(r, 1000), /约 6 分钟后.*第 1\/5 次/);
});

test("parses compaction retry", () => {
  const r = parseRetryLog(span + "remote compaction v2 stream failed; retrying request after delay turn_id=01a2407a-4471-7cf0-98d5-cffba6acdd45 retries=1 max_retries=2 compact_error=Selected model is at capacity. Please try a different model.", "260707", 0);
  assert.ok(r);
  assert.equal(r.kind, "compact"); assert.equal(r.retries, 1); assert.equal(r.maxRetries, 2); assert.equal(r.delayMs, null);
  assert.match(upstreamRetryMessage(r), /上下文压缩/);
});

test("ignores unrelated warnings", () => {
  assert.equal(parseRetryLog("state db discrepancy during list_threads_db: stale_db_path_retained", "x", 0), null);
});

test("reads accounts with a running turn every tick, every account once per idle interval, on one open connection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retry-monitor-"));
  const writers: DatabaseSync[] = [];
  try {
    const accounts = ["codex-a", "codex-b", "ark-pay"].map(id => {
      const codexHome = path.join(root, id);
      fs.mkdirSync(codexHome);
      const db = new DatabaseSync(path.join(codexHome, "logs_2.sqlite"));
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, feedback_log_body TEXT)");
      writers.push(db);
      return { id, codexHome, ...(id === "ark-pay" ? { kind: "api-provider" } : {}) };
    });
    const poolFile = path.join(root, "pool.json");
    fs.writeFileSync(poolFile, JSON.stringify({ accounts }));
    const seen: UpstreamRetry[] = [];
    const monitor = new UpstreamRetryMonitor(poolFile, retry => seen.push(retry));
    let turn = 0;
    const write = (index: number) => writers[index].prepare("INSERT INTO logs (ts, level, target, feedback_log_body) VALUES (?, 'WARN', 'codex_core::responses_retry', ?)")
      .run(1_800_000_000, `${span}retrying sampling request (1/5 in 323.9s)... turn_id=01a24062-1644-7c23-9e2c-88d5d7a7d8${String(turn++).padStart(2, "0")} retries=1 max_retries=5 sampling_error=Selected model is at capacity.`);
    const active = () => ["codex-a"];
    const t0 = 1_000_000;
    monitor.tick(10_000, active, t0); // first read: positions every account at its newest row
    const connection = (monitor as unknown as { sources: Map<string, { db: unknown }> }).sources.get("codex-a")!.db;
    assert.ok(connection);
    write(0); write(1); write(2);
    monitor.tick(10_000, active, t0 + 2_500);
    assert.deepEqual(seen.map(retry => retry.accountId), ["codex-a"]);
    assert.equal(seen[0].accountKind, "codex-account");
    monitor.tick(10_000, () => [], t0 + 5_000); // no running turn: nothing until the idle interval
    assert.equal(seen.length, 1);
    monitor.tick(10_000, active, t0 + 10_000);
    assert.deepEqual(seen.map(retry => `${retry.accountId}:${retry.accountKind}`), ["codex-a:codex-account", "codex-b:codex-account", "ark-pay:api-provider"]);
    assert.equal((monitor as unknown as { sources: Map<string, { db: unknown }> }).sources.get("codex-a")!.db, connection);
    monitor.stop();
  } finally {
    for (const db of writers) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failing consumer does not pause the account's log reader", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retry-monitor-consumer-"));
  const db = new DatabaseSync(path.join(root, "logs_2.sqlite"));
  try {
    db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, feedback_log_body TEXT)");
    fs.writeFileSync(path.join(root, "pool.json"), JSON.stringify({ accounts: [{ id: "a", codexHome: root }] }));
    let calls = 0;
    const monitor = new UpstreamRetryMonitor(path.join(root, "pool.json"), () => { calls += 1; throw new Error("consumer bug"); });
    monitor.poll();
    const insert = () => db.prepare("INSERT INTO logs (ts, level, target, feedback_log_body) VALUES (1, 'WARN', 'codex_core::responses_retry', ?)")
      .run(`retrying sampling request (1/5 in 300s)... turn_id=01a24062-1644-7c23-9e2c-88d5d7a7d8dd sampling_error=at capacity`);
    insert(); monitor.poll();
    insert(); monitor.poll();
    assert.equal(calls, 2);
    monitor.stop();
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
