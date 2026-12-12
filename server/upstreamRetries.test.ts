import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseRetryLog, parseRetryNotification, RetryNoticeCheck, upstreamRetryMessage, UpstreamRetryMonitor, type RetryNotice, type UpstreamRetry } from "./upstreamRetries.js";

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

// Codex 0.177.3, taken from an account's logs_2.sqlite on 2026-12-12 (span shortened).
const STREAM_177 = 'session_loop{thread_id=01a267f5-c934-7a92-bb44-70fd0f82635d}:turn{otel.name="session_task.turn" thread.id=01a267f5-c934-7a92-bb44-70fd0f82635d turn.id=01a267f5-c945-74c3-8d85-d9cc71816231 model=gpt-6.3-astra}:run_sampling_request{turn_id=01a267f5-c945-74c3-8d85-d9cc71816231 model=gpt-6.3-astra cwd=/tmp/x}:handle_response_stream_error{request=Sampling}: retrying response stream turn_id=01a267f5-c945-74c3-8d85-d9cc71816231 request=Sampling retries=1 max_retries=5 delay=372.998925659s error_kind="server_overloaded"';

test("parses the 0.177 response-stream retry record as an 'at capacity' sampling retry", () => {
  const r = parseRetryLog(STREAM_177, "260831", 1000);
  assert.ok(r);
  assert.equal(r.kind, "sampling");
  assert.equal(r.turnId, "01a267f5-c945-74c3-8d85-d9cc71816231");
  assert.equal(r.retries, 1); assert.equal(r.maxRetries, 5);
  assert.equal(r.delayMs, 372999);
  assert.match(r.reason, /at capacity/);
  assert.match(upstreamRetryMessage(r, 1000), /模型容量不足.*约 7 分钟后.*第 1\/5 次/);
});

test("0.177 records: compaction requests, millisecond delays and other error kinds", () => {
  const compact = parseRetryLog(STREAM_177.replace(/request=Sampling/g, "request=RemoteCompactionV2").replace("372.998925659s", "800ms"), "a", 0);
  assert.ok(compact);
  assert.equal(compact.kind, "compact"); assert.equal(compact.delayMs, 800);
  const other = parseRetryLog(STREAM_177.replace("server_overloaded", "response_stream_disconnected"), "a", 0);
  assert.ok(other);
  assert.equal(other.reason, "error_kind=response_stream_disconnected");
  assert.doesNotMatch(other.reason, /at capacity/);
});

test("the log reader reports 0.177 records", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retry-monitor-177-"));
  const db = new DatabaseSync(path.join(root, "logs_2.sqlite"));
  try {
    db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, level TEXT, target TEXT, feedback_log_body TEXT)");
    fs.writeFileSync(path.join(root, "pool.json"), JSON.stringify({ accounts: [{ id: "260831", codexHome: root }] }));
    const seen: UpstreamRetry[] = [];
    const monitor = new UpstreamRetryMonitor(path.join(root, "pool.json"), retry => seen.push(retry));
    monitor.poll();
    db.prepare("INSERT INTO logs (ts, level, target, feedback_log_body) VALUES (1797040501, 'WARN', 'codex_core::responses_retry', ?)").run(STREAM_177);
    monitor.poll();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].at, 1797040501000);
    assert.match(seen[0].reason, /at capacity/);
    monitor.stop();
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The app-server notice 0.177.3 sent for the same retry.
const NOTICE = { method: "error", params: { threadId: "01a267f5-c934-7a92-bb44-70fd0f82635d", turnId: "01a267f5-c945-74c3-8d85-d9cc71816231", willRetry: true,
  error: { message: "Reconnecting... 1/5", codexErrorInfo: "serverOverloaded", additionalDetails: "Selected model is at capacity. Please try a different model.", misalignment: null } } };

test("parses Codex's capacity retry notice", () => {
  const n = parseRetryNotification(NOTICE, "260831", 5);
  assert.deepEqual(n, { accountId: "260831", turnId: "01a267f5-c945-74c3-8d85-d9cc71816231", at: 5, retries: 1, maxRetries: 5, capacity: true,
    reason: "Selected model is at capacity. Please try a different model." });
  assert.equal(parseRetryNotification({ ...NOTICE, params: { ...NOTICE.params, willRetry: false } }, "260831", 5), null);
  assert.equal(parseRetryNotification(NOTICE, null, 5), null);
  const disconnect = parseRetryNotification({ method: "error", params: { turnId: "t", willRetry: true, error: { message: "Reconnecting... 2/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } } }, "a", 0);
  assert.equal(disconnect?.capacity, false);
});

test("a capacity notice without a log record is handed on once the grace period passes", async () => {
  const missing: RetryNotice[] = [];
  const check = new RetryNoticeCheck(notice => missing.push(notice), 20);
  const notice = parseRetryNotification(NOTICE, "260831", 5)!;
  check.notice(notice);
  check.notice({ ...notice, turnId: "other-turn", capacity: false }); // not a capacity retry: never handed on
  const matched = { ...notice, turnId: "01a267f5-0000-7000-8000-000000000001" };
  check.notice(matched);
  check.record({ accountId: "260831", turnId: matched.turnId, kind: "sampling", retries: 1, maxRetries: 5, delayMs: 372_999, reason: "", at: 5 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(missing.map(n => n.turnId), [notice.turnId]);
  check.stop();
});
