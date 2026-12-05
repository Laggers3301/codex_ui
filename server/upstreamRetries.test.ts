import { test } from "vitest";
import assert from "node:assert/strict";
import { parseRetryLog, upstreamRetryMessage } from "./upstreamRetries.js";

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
