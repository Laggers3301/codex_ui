import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { readableRolloutPath } from "./rolloutStorage.js";

// Storage policy of thread-events.sqlite: what is stored, how compressed rollouts are
// recognised as unchanged, and how freed pages are returned to the filesystem.

let root = "";
async function setup(prefix: string) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root);
  vi.resetModules();
  return root;
}
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules();
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = "";
});
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const user = (text: string, id?: string) => ({ type: "response_item", payload: { type: "message", ...(id ? { id } : {}), role: "user", content: [{ type: "input_text", text }] } });
const agent = (text: string, id?: string) => ({ type: "response_item", payload: { type: "message", ...(id ? { id } : {}), role: "assistant", content: [{ type: "output_text", text }] } });

it("stores search text only for user and agent messages and still extends tool records to their output", async () => {
  await setup("thread-index-search-text-");
  const file = path.join(root, "rollout-thread.jsonl");
  await fs.writeFile(file, jsonl([
    { type: "session_meta", payload: { id: "thread", timestamp: "2026-12-01T00:00:00Z", cwd: "/w", base_instructions: { text: "x".repeat(30000) } } },
    { type: "turn_context", payload: { turn_id: "turn" } },
    user("用户的问题 alpha", "u1"),
    { type: "response_item", payload: { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "plan" }, { type: "summary_text", text: "more" }] } },
    { type: "response_item", payload: { type: "function_call", id: "fc1", call_id: "call-1", name: "exec_command", arguments: "{\"cmd\":\"ls -la\"}" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "call-1", output: "total 0\nfile-a" } },
    { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "orphan", output: "no call record" } },
    { type: "event_msg", payload: { type: "image_generation_end", revised_prompt: "a cat", saved_path: "/tmp/cat.png" } },
    agent("助手的回答 beta", "a1")
  ]));
  const index = await import("./threadEventIndex.js");
  const page = await index.readIndexedThreadPage(file, "thread", { limit: 50 });
  expect(page.history.totalItems).toBe(6);
  const db = new DatabaseSync(path.join(root, "index.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT kind, record_id, search_text, start_offset, end_offset FROM thread_records WHERE thread_id='thread' ORDER BY ordinal").all() as Array<{ kind: string; record_id: string; search_text: string; start_offset: number; end_offset: number }>;
    expect(rows.map(row => row.kind)).toEqual(["user", "reasoning", "tool", "tool-output", "image", "agent"]);
    expect(Object.fromEntries(rows.map(row => [row.kind, row.search_text]))).toEqual({
      user: "用户的问题 alpha", reasoning: "", tool: "", "tool-output": "", image: "", agent: "助手的回答 beta"
    });
    // The call's record still spans its output line (item reads rely on it).
    const raw = await fs.readFile(file);
    const outputLineEnd = raw.indexOf("\n", raw.indexOf("function_call_output")) + 1;
    expect(rows.find(row => row.kind === "tool")!.end_offset).toBe(outputLineEnd);
    const item = await index.readIndexedThreadItem(file, "thread", "call-1");
    expect(JSON.stringify(item)).toContain("file-a");
    // session_meta keeps every field except the prompt.
    const meta = JSON.parse(String((db.prepare("SELECT metadata_line FROM thread_files WHERE thread_id='thread'").get() as { metadata_line: string }).metadata_line));
    expect(meta).toEqual({ type: "session_meta", payload: { id: "thread", timestamp: "2026-12-01T00:00:00Z", cwd: "/w" } });
  } finally { db.close(); }
});

it("compacts a legacy session_meta row the next time the thread is appended", async () => {
  await setup("thread-index-meta-");
  const file = path.join(root, "rollout-thread.jsonl");
  await fs.writeFile(file, jsonl([{ type: "session_meta", payload: { id: "thread", timestamp: "2026-12-01T00:00:00Z" } }, { type: "turn_context", payload: { turn_id: "turn" } }, user("first")]));
  const index = await import("./threadEventIndex.js");
  await index.readIndexedThreadPage(file, "thread", { limit: 10 });
  const legacy = JSON.stringify({ type: "session_meta", payload: { id: "thread", timestamp: "2026-12-01T00:00:00Z", base_instructions: { text: "y".repeat(20000) } } });
  const writer = new DatabaseSync(path.join(root, "index.sqlite"));
  writer.prepare("UPDATE thread_files SET metadata_line=? WHERE thread_id='thread'").run(legacy);
  await fs.appendFile(file, jsonl([agent("second")]));
  await index.readIndexedThreadPage(file, "thread", { limit: 10 });
  const stored = String((writer.prepare("SELECT metadata_line FROM thread_files WHERE thread_id='thread'").get() as { metadata_line: string }).metadata_line);
  writer.close();
  expect(JSON.parse(stored)).toEqual({ type: "session_meta", payload: { id: "thread", timestamp: "2026-12-01T00:00:00Z" } });
  expect(index.compactSessionMetaLine("not json \"base_instructions\"")).toBe("not json \"base_instructions\"");
});

it("keeps an archived (zstd) index across cache refills, microsecond mtime drift and legacy cache inodes", async () => {
  await setup("thread-index-archive-");
  const file = path.join(root, "rollout-archive.jsonl");
  const first = [{ type: "session_meta", payload: { id: "archive" } }, { type: "turn_context", payload: { turn_id: "turn" } }, user("archived question", "u1"), agent("archived answer", "a1")];
  await fs.writeFile(file + ".zst", zstdCompressSync(Buffer.from(jsonl(first))));
  const index = await import("./threadEventIndex.js");
  await index.readIndexedThreadPage(file, "archive", { limit: 10 });
  const db = new DatabaseSync(path.join(root, "index.sqlite"));
  const state = () => db.prepare("SELECT inode, size, mtime_ms, indexed_offset, index_generation, updated_at FROM thread_files WHERE thread_id='archive'").get() as Record<string, number>;
  const rowids = () => (db.prepare("SELECT rowid FROM thread_records WHERE thread_id='archive' ORDER BY ordinal").all() as Array<{ rowid: number }>).map(row => row.rowid);
  try {
    const archive = await fs.stat(file + ".zst");
    // Production rows: inode of a since-evicted cache file, mtime a few microseconds off.
    db.prepare("UPDATE thread_files SET inode=987654321, mtime_ms=? WHERE thread_id='archive'").run(archive.mtimeMs - 0.0049);
    const before = state(), beforeRows = rowids();
    const cache = await readableRolloutPath(file);
    await fs.unlink(cache);
    const page = await index.readIndexedThreadPage(file, "archive", { limit: 10 });
    expect(JSON.stringify(page.thread)).toContain("archived answer");
    expect(state()).toEqual(before);
    expect(rowids()).toEqual(beforeRows);

    // An archive that grew before it was re-compressed is indexed incrementally, not rebuilt.
    await fs.writeFile(file + ".zst", zstdCompressSync(Buffer.from(jsonl([...first, user("later question", "u2")]))));
    await fs.utimes(file + ".zst", new Date(), new Date(archive.mtimeMs + 60_000));
    const grown = await index.readIndexedThreadPage(file, "archive", { limit: 10 });
    expect(grown.history.totalItems).toBe(3);
    expect(state().index_generation).toBe(before.index_generation);
    expect(rowids().slice(0, 2)).toEqual(beforeRows);
  } finally { db.close(); }
});

it("returns free pages of an INCREMENTAL index in batches, only while no index write is pending", async () => {
  await setup("thread-index-reclaim-");
  const file = path.join(root, "rollout-thread.jsonl");
  await fs.writeFile(file, jsonl([{ type: "session_meta", payload: { id: "thread" } }, { type: "turn_context", payload: { turn_id: "turn" } }, user("hello")]));
  const index = await import("./threadEventIndex.js");
  await index.readIndexedThreadPage(file, "thread", { limit: 10 });
  const other = new DatabaseSync(path.join(root, "index.sqlite"));
  try {
    expect(other.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
    other.exec("CREATE TABLE scratch(x); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500) INSERT INTO scratch SELECT randomblob(3000) FROM n; DROP TABLE scratch;");
    const free = Number((other.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
    expect(free).toBeGreaterThan(1000);
    // A pending index write defers the round.
    await fs.appendFile(file, jsonl([agent("pending")]));
    const pending = index.warmThreadIndex(file, "thread");
    expect(await index.reclaimIndexSpace({ force: true, minFreeBytes: 0, pauseMs: 0, log: () => undefined })).toBeNull();
    await pending;
    const logs: string[] = [];
    const result = await index.reclaimIndexSpace({ force: true, minFreeBytes: 0, batchPages: 400, pauseMs: 0, log: message => logs.push(message) });
    expect(result).toMatchObject({ stoppedForWrites: false, freePagesLeft: 0 });
    expect(result!.batches).toBeGreaterThanOrEqual(3);
    expect(result!.freedPages).toBeGreaterThan(1000);
    expect(logs.filter(line => /incremental_vacuum batch \d+: \d+ pages in \d+ ms/.test(line))).toHaveLength(result!.batches);
    // Below the threshold nothing runs.
    expect(await index.reclaimIndexSpace({ force: true, pauseMs: 0, log: () => undefined })).toBeNull();
    expect(other.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  } finally { other.close(); }
});

it("leaves an auto_vacuum=NONE index untouched", async () => {
  await setup("thread-index-reclaim-none-");
  const legacy = new DatabaseSync(path.join(root, "index.sqlite"));
  legacy.exec("CREATE TABLE scratch(x); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600) INSERT INTO scratch SELECT randomblob(3000) FROM n; DROP TABLE scratch;");
  const index = await import("./threadEventIndex.js");
  try {
    expect(legacy.prepare("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
    const free = Number((legacy.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
    expect(free).toBeGreaterThan(500);
    expect(await index.reclaimIndexSpace({ force: true, minFreeBytes: 0, pauseMs: 0, log: () => undefined })).toBeNull();
    expect(Number((legacy.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count)).toBe(free);
  } finally { legacy.close(); }
});
