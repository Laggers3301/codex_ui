import {rolloutPreviewRecords} from "./rolloutPreview.js";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverConfig } from "./config.js";
import { isInternalUserMessageText } from "./internalUserMessage.js";
import { readThreadFromJsonl, readThreadSummaryFromJsonl } from "./threadFallback.js";
import {rolloutLogicalStat, openReadableRollout} from './rolloutStorage.js';
import { HistoryReadScheduler } from './historyReadScheduler.js';

type JsonRecord = Record<string, unknown>;
export interface ThreadPageReadCache {
  key?:string;totals?:{value?:number;max_ordinal?:number;min_ordinal?:number};
  modeResolved?:boolean;mode?:'plan'|'default';
}

interface FileState {
  threadId: string;
  filePath: string;
  inode: number;
  size: number;
  mtimeMs: number;
  indexedOffset: number;
  currentTurnId: string | null;
  metadataLine: string | null;
  generation: number;
}

interface IndexedRecord {
  ordinal: number;
  recordId: string;
  turnId: string;
  startOffset: number;
  endOffset: number;
  searchText: string;
}

export interface IndexedSearchMatch {
  threadId: string;
  turnId: string;
  itemId: string;
  query: string;
  snippet: string;
  cursor: string;
  ordinal: number;
}

const indexPath = process.env.CODEX_THREAD_INDEX_DB
  ?? path.join(serverConfig.dataDir, "thread-events.sqlite");
await fs.mkdir(path.dirname(indexPath), { recursive: true });
const db = new DatabaseSync(indexPath);
// auto_vacuum only takes effect on a database that has no tables yet, and must precede
// journal_mode=WAL to do so. Existing files keep their mode (see reclaimIndexSpace below).
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA auto_vacuum = INCREMENTAL;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA journal_size_limit = 268435456;
  PRAGMA temp_store = MEMORY;
  CREATE TABLE IF NOT EXISTS thread_files (
    thread_id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    inode INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    indexed_offset INTEGER NOT NULL,
    current_turn_id TEXT,
    metadata_line TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_turns (
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER,
    PRIMARY KEY (thread_id, turn_id)
  );
  CREATE TABLE IF NOT EXISTS thread_records (
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    record_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    call_id TEXT,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    search_text TEXT NOT NULL,
    PRIMARY KEY (thread_id, ordinal),
    UNIQUE (thread_id, record_id)
  );
  CREATE INDEX IF NOT EXISTS thread_records_call_idx ON thread_records(thread_id, call_id);
  CREATE INDEX IF NOT EXISTS thread_records_turn_idx ON thread_records(thread_id, turn_id, ordinal);
  -- 历史分页按偏移窗口计数（COUNT/MIN/MAX ordinal）时只扫描索引、不回表读 search_text。
  CREATE INDEX IF NOT EXISTS thread_records_offset_idx ON thread_records(thread_id, start_offset, end_offset, ordinal);
`);
// thread_records_fts (legacy trigram FTS5, ~12 GB) is no longer read: message search lives in
// chat-search.sqlite (chatSearchWorker). Writing it ran FTS5 segment merges on the main thread
// (single INSERT up to 357 s, DELETE 168 s, event loop stalled 442 s on 2026-12-05 17:34).
// The table is left in place until it is dropped offline (see 01-drop-legacy-fts.sql).
db.exec("BEGIN IMMEDIATE");
try {
  if (!(db.prepare("PRAGMA table_info(thread_files)").all() as Array<{ name: string }>).some(column => column.name === "index_generation")) {
    db.exec("ALTER TABLE thread_files ADD COLUMN index_generation INTEGER NOT NULL DEFAULT 0");
  }
  db.exec("COMMIT");
} catch (error) { db.exec("ROLLBACK"); throw error; }

const updateLocks = new Map<string, Promise<void>>();
let writeQueue: Promise<void> = Promise.resolve();
let activeIndexWrites = 0;

// Space reclaim. Rebuilding a large thread (or the whole index) frees gigabytes that an
// auto_vacuum=NONE file never returns: the production index kept 15 GB of free pages in 26 GB.
// A database created as auto_vacuum=INCREMENTAL (new files, and the offline compaction in
// scripts/compact-thread-events.mjs) is shrunk here in small batches, only while no index
// write is queued or running, at most one round per hour. NONE databases are left alone.
const RECLAIM_MIN_FREE_BYTES = 256 * 1024 * 1024;
const RECLAIM_BATCH_PAGES = 4096;
const RECLAIM_MAX_BATCHES = 64;
const RECLAIM_PAUSE_MS = 250;
const RECLAIM_ROUND_INTERVAL_MS = 60 * 60 * 1000;
const RECLAIM_CHECK_INTERVAL_MS = 5 * 60 * 1000;
let lastReclaimRound = 0;
let reclaimRunning = false;

function indexIdle(): boolean {
  return updateLocks.size === 0 && activeIndexWrites === 0;
}

function pragmaNumber(name: string): number {
  return Number(Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0] ?? 0);
}

export interface IndexReclaimResult { batches: number; freedPages: number; freePagesLeft: number; stoppedForWrites: boolean }

export async function reclaimIndexSpace(options: {
  force?: boolean; minFreeBytes?: number; batchPages?: number; maxBatches?: number; pauseMs?: number;
  log?: (message: string) => void;
} = {}): Promise<IndexReclaimResult | null> {
  const now = Date.now();
  if (reclaimRunning || !indexIdle()) return null;
  if (!options.force && now - lastReclaimRound < RECLAIM_ROUND_INTERVAL_MS) return null;
  if (pragmaNumber("auto_vacuum") !== 2) return null; // 2 = INCREMENTAL
  const pageSize = pragmaNumber("page_size");
  const minFreeBytes = options.minFreeBytes ?? RECLAIM_MIN_FREE_BYTES;
  if (pragmaNumber("freelist_count") * pageSize <= minFreeBytes) return null;
  const batchPages = Math.max(1, Math.floor(options.batchPages ?? RECLAIM_BATCH_PAGES));
  const maxBatches = options.maxBatches ?? RECLAIM_MAX_BATCHES;
  const pauseMs = options.pauseMs ?? RECLAIM_PAUSE_MS;
  const log = options.log ?? ((message: string) => console.log(message));
  lastReclaimRound = now;
  reclaimRunning = true;
  const result: IndexReclaimResult = { batches: 0, freedPages: 0, freePagesLeft: pragmaNumber("freelist_count"), stoppedForWrites: false };
  try {
    while (result.batches < maxBatches && result.freePagesLeft > 0) {
      // Through the writer queue, so a batch never interleaves with an index transaction.
      const batch = writeQueue.then(() => {
        if (!indexIdle()) return null;
        const before = pragmaNumber("freelist_count");
        const started = performance.now();
        db.exec(`PRAGMA incremental_vacuum(${batchPages})`);
        return { before, after: pragmaNumber("freelist_count"), ms: performance.now() - started };
      });
      writeQueue = batch.then(() => undefined, () => undefined);
      const done = await batch;
      if (!done) { result.stoppedForWrites = true; break; }
      result.batches += 1;
      result.freedPages += done.before - done.after;
      result.freePagesLeft = done.after;
      log(`[thread-index] incremental_vacuum batch ${result.batches}: ${done.before - done.after} pages in ${done.ms.toFixed(0)} ms, ${done.after} free pages left`);
      if (done.before === done.after) break;
      await new Promise<void>(resolve => setTimeout(resolve, pauseMs));
      if (!indexIdle()) { result.stoppedForWrites = true; break; }
    }
  } finally {
    reclaimRunning = false;
  }
  log(`[thread-index] space reclaim round: ${result.batches} batches, ${(result.freedPages * pageSize / 1048576).toFixed(0)} MiB returned, ${result.freePagesLeft} free pages left${result.stoppedForWrites ? " (paused for index writes)" : ""}`);
  return result;
}

const reclaimTimer = setInterval(() => {
  void reclaimIndexSpace().catch(error => console.warn("[thread-index] space reclaim failed:", error instanceof Error ? error.message : error));
}, RECLAIM_CHECK_INTERVAL_MS);
reclaimTimer.unref();

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function textFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((entry) => {
    if (typeof entry === "string") return entry;
    const record = asRecord(entry);
    return typeof record.text === "string"
      ? record.text
      : typeof record.content === "string"
        ? record.content
        : "";
  }).filter(Boolean).join("\n");
}

function boundedText(value: unknown, maxChars = 64 * 1024): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (value !== undefined && value !== null) {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  return text.replace(/\u0000/g, "").slice(0, maxChars);
}

function messageIsHidden(payload: JsonRecord): boolean {
  if (payload.role === "developer") return true;
  if (payload.role !== "user") return false;
  const text = textFromContent(payload.content).trim();
  return isInternalUserMessageText(text);
}

function turnIdFromPayload(payload: JsonRecord, fallback: string | null): string | null {
  if (typeof payload.turn_id === "string" && payload.turn_id) return payload.turn_id;
  const metadata = asRecord(payload.internal_chat_message_metadata_passthrough);
  return typeof metadata.turn_id === "string" && metadata.turn_id ? metadata.turn_id : fallback;
}

// search_text is read back only for user and agent messages (chat-search imports
// kind IN ('user','agent'); page and item reads never select it). Tool calls, tool output,
// reasoning and images store an empty string: their text was ~64% of a 26 GB index that
// nothing queried. Which records exist (and so paging) is unchanged.
function recordDescriptor(payload: JsonRecord): { kind: string; recordId: string | null; callId: string | null; searchText: string } | null {
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "message") {
    if (messageIsHidden(payload)) return null;
    const text = textFromContent(payload.content).trim();
    if (!text) return null;
    return {
      kind: payload.role === "user" ? "user" : "agent",
      recordId: typeof payload.id === "string" ? payload.id : null,
      callId: null,
      searchText: text
    };
  }
  if (type === "reasoning") {
    // Unchanged record-selection rule (note: map passes the index as maxChars, so this is
    // non-empty only from the second summary entry on). Changing it would change paging.
    const text = Array.isArray(payload.summary) ? payload.summary.map(boundedText).join("\n") : "";
    if (!text.trim()) return null;
    return { kind: "reasoning", recordId: typeof payload.id === "string" ? payload.id : null, callId: null, searchText: "" };
  }
  const isToolCall = type === "function_call" || type === "custom_tool_call" || type === "tool_call"
    || ((typeof payload.name === "string" || typeof payload.tool === "string") && ("arguments" in payload || "input" in payload || "params" in payload));
  if (isToolCall) {
    const recordId = typeof payload.id === "string" ? payload.id : null;
    const callId = typeof payload.call_id === "string"
      ? payload.call_id
      : typeof payload.tool_call_id === "string"
        ? payload.tool_call_id
        : recordId;
    return { kind: "tool", recordId, callId, searchText: "" };
  }
  return null;
}

function toolOutputDescriptor(payload: JsonRecord): { callId: string } | null {
  const type = typeof payload.type === "string" ? payload.type : "";
  const isOutput = type === "function_call_output" || type === "custom_tool_call_output" || type === "tool_call_output"
    || (("output" in payload || "result" in payload) && ("call_id" in payload || "tool_call_id" in payload));
  if (!isOutput) return null;
  const callId = typeof payload.call_id === "string"
    ? payload.call_id
    : typeof payload.tool_call_id === "string"
      ? payload.tool_call_id
      : "";
  return callId ? { callId } : null;
}

// session_meta carries the model's full base_instructions (~21 KB of a ~21 KB line). The index
// keeps the record only for chat-search (payload.timestamp), so the prompt is dropped and every
// other field kept. Also keeps thread_files rows within one page: readers of index_generation
// (stored after metadata_line) no longer walk an overflow chain per row.
export function compactSessionMetaLine(line: string): string {
  if (!line.includes('"base_instructions"')) return line;
  try {
    const record = JSON.parse(line) as JsonRecord;
    const payload = asRecord(record.payload);
    if (!("base_instructions" in payload)) return line;
    const { base_instructions: _omitted, ...rest } = payload;
    return JSON.stringify({ ...record, payload: rest });
  } catch {
    return line;
  }
}

// metadata_line is the session_meta record (rows written before compactSessionMetaLine: ~21 KB). Only the
// incremental writer needs it; the warm-up scan and page reads just compare versions, and
// materialising it for every thread on every pass was a steady stream of garbage.
function fileState(threadId: string, options: { metadata?: boolean } = {}): FileState | null {
  const withMetadata = options.metadata !== false;
  const row = db.prepare(`
    SELECT thread_id, file_path, inode, size, mtime_ms, indexed_offset, current_turn_id, ${withMetadata ? "metadata_line" : "NULL AS metadata_line"}, index_generation
    FROM thread_files WHERE thread_id = ?
  `).get(threadId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    threadId: String(row.thread_id),
    filePath: String(row.file_path),
    inode: Number(row.inode),
    size: Number(row.size),
    mtimeMs: Number(row.mtime_ms),
    indexedOffset: Number(row.indexed_offset),
    currentTurnId: typeof row.current_turn_id === "string" ? row.current_turn_id : null,
    metadataLine: typeof row.metadata_line === "string" ? row.metadata_line : null,
    generation: Number(row.index_generation ?? 0)
  };
}

function resetThread(threadId: string): void {
  db.prepare("DELETE FROM thread_records WHERE thread_id = ?").run(threadId);
  db.prepare("DELETE FROM thread_turns WHERE thread_id = ?").run(threadId);
  db.prepare("DELETE FROM thread_files WHERE thread_id = ?").run(threadId);
}

function nextOrdinal(threadId: string): number {
  const row = db.prepare("SELECT COALESCE(MAX(ordinal), 0) AS value FROM thread_records WHERE thread_id = ?").get(threadId) as { value?: number };
  return Number(row?.value ?? 0) + 1;
}


async function indexedRecordBoundaryMatches(filePath: string, threadId: string): Promise<boolean> {
  const row = db.prepare(`
    SELECT start_offset FROM thread_records
    WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1
  `).get(threadId) as { start_offset?: number } | undefined;
  if (row?.start_offset === undefined) return true;
  const startOffset = Number(row.start_offset);
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) return false;
  const handle = await openReadableRollout(filePath);
  try {
    if (startOffset === 0) {
      const current = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(current, 0, 1, 0);
      return bytesRead === 1 && current[0] === 123;
    }
    const boundary = Buffer.allocUnsafe(2);
    const { bytesRead } = await handle.read(boundary, 0, 2, startOffset - 1);
    return bytesRead === 2 && boundary[0] === 10 && boundary[1] === 123;
  } finally {
    await handle.close();
  }
}

// A compressed rollout (<path>.zst, read through a private decompression cache) has no stable
// inode or exact mtime: each cache refill is a new file, stamped with the archive's mtime at
// microsecond precision or worse (production drift: 1.5-4.9 us). Treating either as a rewrite
// rebuilt the whole thread on every cache miss: 1 GB archives were reindexed thousands of times
// (index_generation up to 5870) and every rebuild made chat-search delete and reimport the
// thread (~25 M deleted documents). For an archive, identity is path + logical size + mtime to
// the millisecond, never the inode; the record-boundary check still guards appends.
const COMPRESSED_MTIME_TOLERANCE_MS = 1;
interface RolloutVersion { ino: number; size: number; mtimeMs: number; compressed: boolean }

async function rolloutVersion(filePath: string): Promise<RolloutVersion> {
  const plain = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (plain) return { ino: Number(plain.ino), size: plain.size, mtimeMs: plain.mtimeMs, compressed: false };
  // Reads only the zstd frame header (logical size); decompresses only if the header lacks it.
  const logical = await rolloutLogicalStat(filePath);
  return { ino: Number(logical.ino), size: logical.size, mtimeMs: logical.mtimeMs, compressed: true };
}

function sameMtime(a: number, b: number, compressed: boolean): boolean {
  return compressed ? Math.abs(a - b) <= COMPRESSED_MTIME_TOLERANCE_MS : a === b;
}

function sameRolloutFile(state: FileState, filePath: string, version: RolloutVersion): boolean {
  return state.filePath === filePath && (version.compressed || state.inode === version.ino);
}

async function updateThreadIndex(filePath: string, threadId: string): Promise<void> {
  const stat = await rolloutVersion(filePath);
  let state = fileState(threadId);
  // Unchanged: return before the boundary probe, which would decompress a whole archive.
  if (state && sameRolloutFile(state, filePath, stat) && state.size === stat.size
    && sameMtime(stat.mtimeMs, state.mtimeMs, stat.compressed) && stat.size >= state.indexedOffset) return;
  const boundaryMatches = !state || await indexedRecordBoundaryMatches(filePath, threadId);
  const mustReset = Boolean(state && (
    !sameRolloutFile(state, filePath, stat)
    || stat.size < state.indexedOffset
    || (stat.size === state.size && !sameMtime(stat.mtimeMs, state.mtimeMs, stat.compressed))
    || !boundaryMatches
  ));
  let generation = (state?.generation ?? 0) + (mustReset ? 1 : 0);
  if (mustReset) state = null;

  let currentTurnId = state?.currentTurnId ?? null;
  let metadataLine = state?.metadataLine ? compactSessionMetaLine(state.metadataLine) : null;
  let ordinal = mustReset ? 1 : nextOrdinal(threadId);
  let lineStart = state?.indexedOffset ?? 0;
  let operations: Array<() => void> = [];
  let resetPending = mustReset;

  const flushIndexBatch = (indexedOffset: number, complete: boolean): void => {
    if (!operations.length && !resetPending && !complete) return;
    let transactionStarted = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      if (resetPending) resetThread(threadId);
      for (const operation of operations) operation();
      db.prepare(`
        INSERT INTO thread_files(thread_id, file_path, inode, size, mtime_ms, indexed_offset, current_turn_id, metadata_line, updated_at, index_generation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          file_path=excluded.file_path, inode=excluded.inode, size=excluded.size, mtime_ms=excluded.mtime_ms,
          indexed_offset=excluded.indexed_offset, current_turn_id=excluded.current_turn_id,
          metadata_line=excluded.metadata_line, updated_at=excluded.updated_at, index_generation=excluded.index_generation
      `).run(
        threadId,
        filePath,
        stat.ino,
        complete ? stat.size : indexedOffset,
        stat.mtimeMs,
        indexedOffset,
        currentTurnId,
        metadataLine,
        Date.now(),
        generation
      );
      db.exec("COMMIT");
      transactionStarted = false;
      resetPending = false;
      operations = [];
    } catch (error) {
      if (transactionStarted && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };

  // Parse the JSONL before opening a transaction. File streaming is asynchronous;
  // keeping BEGIN open across `await` lets another request enter the same sqlite
  // connection and caused intermittent "transaction within a transaction" 502s.
  for await (const preview of rolloutPreviewRecords(filePath,{start:lineStart})) {
      const line=preview.text,lineEnd=preview.end;
      if (line.trim()) {
        let record: JsonRecord | null = null;
        try { record = asRecord(JSON.parse(line)); } catch { record = null; }
        if (record) {
          const payload = asRecord(record.payload);
          if (record.type === "session_meta") metadataLine = compactSessionMetaLine(line);
          if (record.type === "turn_context" && typeof payload.turn_id === "string") {
            currentTurnId = payload.turn_id;
            const turnId = currentTurnId;
            const startOffset = lineStart;
            operations.push(() => {
              db.prepare(`
                INSERT INTO thread_turns(thread_id, turn_id, start_offset, end_offset) VALUES (?, ?, ?, NULL)
                ON CONFLICT(thread_id, turn_id) DO NOTHING
              `).run(threadId, turnId, startOffset);
            });
          }
          if (record.type === "event_msg") {
            if (payload.type === "thread_rolled_back" && Number.isSafeInteger(payload.num_turns) && Number(payload.num_turns) > 0) {
              // Search projections must rebuild even when the replacement
              // happens to reuse the deleted turn's ordinal range.
              generation += 1;
              currentTurnId = null;
              const count = Number(payload.num_turns);
              operations.push(() => {
                const removed = db.prepare("SELECT turn_id FROM thread_turns WHERE thread_id = ? ORDER BY start_offset DESC LIMIT ?").all(threadId, count) as { turn_id: string }[];
                for (const { turn_id: turnId } of removed) {
                  db.prepare("DELETE FROM thread_records WHERE thread_id = ? AND turn_id = ?").run(threadId, turnId);
                  db.prepare("DELETE FROM thread_turns WHERE thread_id = ? AND turn_id = ?").run(threadId, turnId);
                }
                ordinal = nextOrdinal(threadId);
              });
            } else if (payload.type === "task_started" && typeof payload.turn_id === "string") {
              currentTurnId = payload.turn_id;
              const turnId = currentTurnId;
              const startOffset = lineStart;
              operations.push(() => {
                db.prepare(`
                  INSERT INTO thread_turns(thread_id, turn_id, start_offset, end_offset) VALUES (?, ?, ?, NULL)
                  ON CONFLICT(thread_id, turn_id) DO NOTHING
                `).run(threadId, turnId, startOffset);
              });
            } else if (payload.type === "task_complete" && typeof payload.turn_id === "string") {
              const turnId = payload.turn_id;
              operations.push(() => {
                db.prepare("UPDATE thread_turns SET end_offset = ? WHERE thread_id = ? AND turn_id = ?")
                  .run(lineEnd, threadId, turnId);
              });
            } else if (payload.type === "image_generation_end" && currentTurnId) {
              const recordId = `jsonl-${lineStart}`;
              const turnId = currentTurnId;
              const startOffset = lineStart;
              operations.push(() => {
                const result = db.prepare(`
                  INSERT OR IGNORE INTO thread_records(thread_id, ordinal, record_id, turn_id, kind, call_id, start_offset, end_offset, search_text)
                  VALUES (?, ?, ?, ?, 'image', NULL, ?, ?, '')
                `).run(threadId, ordinal, recordId, turnId, startOffset, lineEnd);
                if (Number(result.changes) > 0) ordinal += 1;
              });
            }
          }
          if (record.type === "response_item") {
            const turnId = turnIdFromPayload(payload, currentTurnId);
            if (turnId) {
              const output = toolOutputDescriptor(payload);
              if (output) {
                const startOffset = lineStart;
                operations.push(() => {
                  // The output extends its call's record (offsets only; its text is not indexed).
                  const matching = db.prepare(`
                    SELECT rowid FROM thread_records
                    WHERE thread_id = ? AND call_id = ? ORDER BY +ordinal DESC LIMIT 1
                  `).get(threadId, output.callId) as { rowid?: number } | undefined;
                  if (matching?.rowid) {
                    db.prepare("UPDATE thread_records SET end_offset = ? WHERE rowid = ?")
                      .run(lineEnd, matching.rowid);
                  } else {
                    const recordId = `${output.callId}-output-${startOffset}`;
                    const result = db.prepare(`
                      INSERT OR IGNORE INTO thread_records(thread_id, ordinal, record_id, turn_id, kind, call_id, start_offset, end_offset, search_text)
                      VALUES (?, ?, ?, ?, 'tool-output', ?, ?, ?, '')
                    `).run(threadId, ordinal, recordId, turnId, output.callId, startOffset, lineEnd);
                    if (Number(result.changes) > 0) ordinal += 1;
                  }
                });
              } else {
                const descriptor = recordDescriptor(payload);
                if (descriptor) {
                  const startOffset = lineStart;
                  const recordId = descriptor.recordId ?? descriptor.callId ?? `jsonl-${startOffset}`;
                  operations.push(() => {
                    const result = db.prepare(`
                      INSERT OR IGNORE INTO thread_records(thread_id, ordinal, record_id, turn_id, kind, call_id, start_offset, end_offset, search_text)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(threadId, ordinal, recordId, turnId, descriptor.kind, descriptor.callId, startOffset, lineEnd, descriptor.searchText);
                    if (Number(result.changes) > 0) ordinal += 1;
                  });
                }
              }
            }
          }
        }
      }
      lineStart = lineEnd;
      if (operations.length >= 256) flushIndexBatch(lineStart, false);
  }
  flushIndexBatch(lineStart, true);
}

export function warmThreadIndex(filePath: string, threadId: string): Promise<void> {
  const existing = updateLocks.get(threadId);
  if (existing) return existing;
  const update = (async () => {
    // Unchanged files never join the writer queue. A background scan of another
    // large conversation must not delay a cursor jump into an indexed file.
    const state = fileState(threadId, { metadata: false });
    if (state) {
      // Native lossless compression changes physical inode, not logical bytes. An archive is
      // checked from its zstd header only, so the cold corpus is never inflated just to compare.
      const version = await rolloutVersion(filePath);
      if (sameRolloutFile(state, filePath, version) && state.size === version.size
        && state.indexedOffset === version.size && sameMtime(state.mtimeMs, version.mtimeMs, version.compressed)) return;
    }
    const write = writeQueue.then(async () => {
      activeIndexWrites += 1;
      try { await updateThreadIndex(filePath, threadId); } finally { activeIndexWrites -= 1; }
    });
    writeQueue = write.catch(() => undefined);
    await write;
  })();
  void update.finally(() => updateLocks.delete(threadId)).catch(() => undefined);
  updateLocks.set(threadId, update);
  return update;
}

function encodeCursor(threadId: string, ordinal: number): string {
  return Buffer.from(JSON.stringify({ v: 1, t: threadId, o: ordinal })).toString("base64url");
}

/** `o` is the exclusive upper ordinal of the page. A search window may also
 *  carry `a`, the ordinal of the hit it must contain (see readIndexedThreadPage). */
function decodeCursor(cursor: string | undefined, threadId: string): { ordinal: number; anchor: number | null } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { v?: unknown; t?: unknown; o?: unknown; a?: unknown };
    if (parsed.v !== 1 || parsed.t !== threadId || !Number.isInteger(parsed.o) || Number(parsed.o) <= 0) return null;
    const anchor = Number.isInteger(parsed.a) && Number(parsed.a) > 0 && Number(parsed.a) < Number(parsed.o) ? Number(parsed.a) : null;
    return { ordinal: Number(parsed.o), anchor };
  } catch {
    return null;
  }
}

async function indexedCollaborationMode(filePath: string, threadId: string): Promise<"plan" | "default" | undefined> {
  // Read the indexed start of recent turns, even when the requested history
  // page begins after turn_context or points to an older turn. Tool output can
  // be very large, so a tail scan is insufficient and a full read is wasteful.
  const turns = db.prepare("SELECT turn_id, start_offset FROM thread_turns WHERE thread_id = ? ORDER BY start_offset DESC LIMIT 4")
    .all(threadId) as Array<{ turn_id: string; start_offset: number }>;
  const handle = await openReadableRollout(filePath);
  try {
    const { size } = await handle.stat();
    for (const turn of turns) {
      const bytes = Buffer.alloc(Math.max(0, Math.min(256 * 1024, size - turn.start_offset)));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, turn.start_offset);
      for (const line of bytes.subarray(0, bytesRead).toString("utf8").split("\n")) {
        let record: JsonRecord; try { record = asRecord(JSON.parse(line)); } catch { continue; }
        const payload = asRecord(record.payload);
        if (record.type !== "turn_context" || payload.turn_id !== turn.turn_id) continue;
        const mode = asRecord(payload.collaboration_mode).mode;
        if (mode === "plan" || mode === "default") return mode;
      }
    }
  } finally { await handle.close(); }
  return undefined;
}

// Bound source bytes BEFORE JSONL buffers, UTF-16 strings and objects coexist.
export const THREAD_PAGE_BYTE_BUDGET = 8 * 1024 * 1024;
const MAX_SINGLE_RECORD_BYTES = 32 * 1024 * 1024;
const historyReads = new HistoryReadScheduler();

export async function indexedHistoryEnd(filePath:string,threadId:string,turnId?:string):Promise<number>{
  await warmThreadIndex(filePath,threadId);
  const row=turnId?db.prepare('SELECT MAX(end_offset) AS n FROM thread_records WHERE thread_id=? AND turn_id=?').get(threadId,turnId):db.prepare('SELECT MAX(end_offset) AS n FROM thread_records WHERE thread_id=?').get(threadId);
  const end=Number(row?.n);if(!Number.isSafeInteger(end)||end<=0)throw new Error('迁移历史分支位置尚未找到，原记录未修改。');return end;
}
export async function indexedBranchCutoffTime(filePath: string, threadId: string, turnId?: string): Promise<number> {
  await warmThreadIndex(filePath, threadId);
  const row = (turnId
    ? db.prepare('SELECT turn_id,start_offset,end_offset FROM thread_turns WHERE thread_id=? AND turn_id=?').get(threadId, turnId)
    : db.prepare('SELECT turn_id,start_offset,end_offset FROM thread_turns WHERE thread_id=? ORDER BY start_offset DESC LIMIT 1').get(threadId)) as {turn_id:string;start_offset:number;end_offset:number|null} | undefined;
  const end = Number(row?.end_offset);
  if (!Number.isSafeInteger(end) || end <= 0) {
    // Older indexes contain an open row even when the native runtime recorded
    // an interruption. Read only the selected turn and require its own marker.
    if (row) {
      const next = db.prepare('SELECT MIN(start_offset) AS offset FROM thread_turns WHERE thread_id=? AND start_offset>?')
        .get(threadId,row.start_offset) as {offset:number|null};
      for await (const preview of rolloutPreviewRecords(filePath,{start:row.start_offset})) {
        if (next.offset!==null && preview.end>next.offset) break;
        if (!preview.text.includes('"turn_aborted"') && !preview.text.includes('"task_interrupted"')) continue;
        let record:JsonRecord;
        try { record=asRecord(JSON.parse(preview.text)); } catch { continue; }
        const payload=asRecord(record.payload);
        if (record.type!=='event_msg'||payload.turn_id!==row.turn_id
          ||(payload.type!=='turn_aborted'&&payload.type!=='task_interrupted')) continue;
        const time=Date.parse(String(record.timestamp));
        if (Number.isFinite(time)) return time;
      }
    }
    throw new Error('分支轮次尚未结束，无法固定子代理历史边界。');
  }
  const file = await openReadableRollout(filePath);
  try {
    const start=Math.max(0,end-128*1024), buffer=Buffer.alloc(end-start);
    await file.read(buffer,0,buffer.length,start);
    const lines=buffer.toString('utf8').split('\n'); if(start)lines.shift();
    for(const line of lines.reverse())try {const record=JSON.parse(line);const time=Date.parse(record.timestamp);if(Number.isFinite(time))return time;}catch{}
    throw new Error('无法确定分支时间，未继承不明确的子代理记录。');
  } finally {await file.close();}
}

export function readIndexedThreadPage(
  filePath: string,
  threadId: string,
  options: { cursor?: string; before?: number; limit: number; backgroundRefresh?: boolean; maxEndOffset?: number; minStartOffset?:number; sessionsRoot?:string;readCache?:ThreadPageReadCache }
) {
  return historyReads.run(async () => {
    const state = fileState(threadId, { metadata: false });
    const boundaryMatches = !state || await indexedRecordBoundaryMatches(filePath, threadId);
    if (options.backgroundRefresh && state && boundaryMatches) {
      const existingUpdate = updateLocks.get(threadId);
      if (existingUpdate) await existingUpdate;
      else void warmThreadIndex(filePath, threadId).catch(() => undefined);
    } else {
      await warmThreadIndex(filePath, threadId);
    }
  }, () => readIndexedThreadPageUnlocked(filePath, threadId, options));
}

async function readIndexedThreadPageUnlocked(
  filePath: string,
  threadId: string,
  options: { cursor?: string; before?: number; limit: number; backgroundRefresh?: boolean; maxEndOffset?: number; minStartOffset?:number; sessionsRoot?:string;readCache?:ThreadPageReadCache }
) {
  const cache=options.readCache,state=cache?fileState(threadId,{metadata:false}):null;
  // Caller-owned pagination cache, invalidated by index generation, append,
  // rewrite, path and cutoff. Live histories therefore cannot reuse stale
  // counts/mode, while a frozen archive avoids rescanning them on every page.
  const cacheKey=JSON.stringify([threadId,filePath,state?.generation,state?.indexedOffset,state?.size,state?.mtimeMs,options.maxEndOffset,options.minStartOffset]);
  if(cache&&cache.key!==cacheKey){cache.key=cacheKey;delete cache.totals;delete cache.mode;cache.modeResolved=false;}
  const collaborationMode = cache?.modeResolved?cache.mode:await indexedCollaborationMode(filePath, threadId);
  if(cache){cache.mode=collaborationMode;cache.modeResolved=true;}
  const withMode = (thread: JsonRecord) => collaborationMode ? { ...thread, collaborationMode } : thread;
  const maxEndOffset = options.maxEndOffset ?? Number.MAX_SAFE_INTEGER;
  const minStartOffset=options.minStartOffset??0;
  if(!Number.isSafeInteger(minStartOffset)||minStartOffset<0)throw Error('Invalid history start boundary');
  if (!Number.isSafeInteger(maxEndOffset) || maxEndOffset < 0) throw new Error("Invalid inherited history boundary");
  // Without an inherited-history window the two offset predicates are vacuous (offsets are
  // never negative nor above MAX_SAFE_INTEGER). Then the totals come straight from the primary
  // key, a covering index; with the predicates the planner picked the (thread_id, turn_id)
  // index and fetched every row of a 30k-record thread just to read its offsets - over a second
  // on a cold page cache, on the event loop.
  const windowed = maxEndOffset !== Number.MAX_SAFE_INTEGER || minStartOffset !== 0;
  const totalRow = cache?.totals ?? (windowed
    ? db.prepare("SELECT COUNT(*) AS value, COALESCE(MAX(ordinal), 0) AS max_ordinal,MIN(ordinal) AS min_ordinal FROM thread_records WHERE thread_id = ? AND end_offset <= ? AND start_offset >= ?")
      .get(threadId, maxEndOffset, minStartOffset)
    : db.prepare("SELECT COUNT(*) AS value, COALESCE(MAX(ordinal), 0) AS max_ordinal,MIN(ordinal) AS min_ordinal FROM thread_records WHERE thread_id = ?")
      .get(threadId)) as { value?: number; max_ordinal?: number;min_ordinal?:number };
  if(cache)cache.totals=totalRow;
  const totalItems = Number(totalRow.value ?? 0);
  const maxOrdinal = Number(totalRow.max_ordinal ?? 0);
  if (!totalItems) {
    const summary = await readThreadSummaryFromJsonl(filePath, threadId,options.sessionsRoot);
    return {
      thread: withMode(summary),
      history: { totalItems: 0, returnedItems: 0, before: 0, nextBefore: 0, hasOlder: false, nextCursor: null, indexState: "fresh" as const }
    };
  }
  const legacyBefore = Math.max(0, Math.floor(options.before ?? 0));
  const cursor = decodeCursor(options.cursor, threadId);
  // `ordinal >= min_ordinal` cannot drop a matching row (min_ordinal is the MIN over the same
  // window) but stops the PK walk at the window edge. Without it, the last page of a windowed
  // history read every older record of the thread (1.46 s cold on a 47k-record thread).
  // search_text (up to 12 KB/row, overflow pages) is not needed for paging.
  const minOrdinal = Math.max(0, Number(totalRow.min_ordinal ?? 0));
  const selectWindow = (upperExclusive: number) => {
    let rows = (db.prepare(`
      SELECT ordinal, record_id, turn_id, start_offset, end_offset
      FROM thread_records WHERE thread_id = ? AND ordinal < ? AND ordinal >= ? AND end_offset <= ? AND start_offset >= ? ORDER BY ordinal DESC LIMIT ?
    `).all(threadId, upperExclusive, minOrdinal, maxEndOffset,minStartOffset, Math.max(1, options.limit)) as Array<Record<string, unknown>>)
      .map((row): IndexedRecord => ({
        ordinal: Number(row.ordinal), recordId: String(row.record_id), turnId: String(row.turn_id),
        startOffset: Number(row.start_offset), endOffset: Number(row.end_offset), searchText: ""
      })).reverse();
    if (!rows.length) return { rows, rangeEnd: 0 };
    // Keep a contiguous newest suffix. The cursor points at its actual first
    // record so the omitted prefix remains reachable without skipped records.
    let start = rows.length - 1;
    let rangeEnd = rows[start].endOffset;
    if (rangeEnd - rows[start].startOffset > MAX_SINGLE_RECORD_BYTES) {
      throw new Error("Single history record exceeds safe preview size; original history is preserved.");
    }
    while (start > 0) {
      const candidateEnd = Math.max(rangeEnd, rows[start - 1].endOffset);
      if (candidateEnd - rows[start - 1].startOffset > THREAD_PAGE_BYTE_BUDGET) break;
      start -= 1;
      rangeEnd = candidateEnd;
    }
    rows = rows.slice(start);
    return { rows, rangeEnd };
  };
  let window = selectWindow(cursor?.ordinal ?? Math.max(1, maxOrdinal - legacyBefore + 1));
  // A search window leads its hit by some context records. When those newer
  // records alone exhaust the byte budget the hit itself is trimmed away and the
  // client can never find it; end the page at the hit instead.
  if (cursor?.anchor && window.rows.length && window.rows[0].ordinal > cursor.anchor) window = selectWindow(cursor.anchor + 1);
  const { rows, rangeEnd } = window;
  if (!rows.length) {
    const summary = await readThreadSummaryFromJsonl(filePath, threadId,options.sessionsRoot);
    return {
      thread: { ...withMode(summary), turns: [] },
      history: { totalItems, returnedItems: 0, before: totalItems, nextBefore: totalItems, hasOlder: false, nextCursor: null, indexState: "fresh" as const }
    };
  }
  const first = rows[0];
  const last = rows[rows.length - 1];
  const nextInSameTurn = db.prepare(`
    SELECT start_offset FROM thread_records
    WHERE thread_id = ? AND turn_id = ? AND ordinal > ? ORDER BY ordinal ASC LIMIT 1
  `).get(threadId, last.turnId, last.ordinal) as { start_offset?: number } | undefined;
  const turnEnd = nextInSameTurn
    ? undefined
    : db.prepare("SELECT end_offset FROM thread_turns WHERE thread_id = ? AND turn_id = ?")
      .get(threadId, last.turnId) as { end_offset?: number } | undefined;
  const possibleTurnEnd = Math.min(maxEndOffset, Math.max(rangeEnd, Number(turnEnd?.end_offset ?? 0)));
  const endOffset = possibleTurnEnd - first.startOffset <= Math.max(THREAD_PAGE_BYTE_BUDGET, rangeEnd - first.startOffset)
    ? possibleTurnEnd : rangeEnd;
  const parsed = await readThreadFromJsonl(filePath, threadId, options.sessionsRoot, {
    startOffset: first.startOffset,
    endOffset,
    syntheticTurnId: first.turnId
  });
  const hasOlder = first.ordinal > Number(totalRow.min_ordinal??1);
  return {
    thread: withMode(parsed.thread),
    history: {
      totalItems,
      returnedItems: rows.length,
      before: Math.max(0, maxOrdinal - last.ordinal),
      nextBefore: Math.max(0, maxOrdinal - first.ordinal + 1),
      hasOlder,
      nextCursor: hasOlder ? encodeCursor(threadId, first.ordinal) : null,
      indexState: "fresh" as const
    }
  };
}

function snippet(text: string, query: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const index = normalized.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  const start = Math.max(0, index < 0 ? 0 : index - 55);
  const end = Math.min(normalized.length, (index < 0 ? 0 : index) + query.length + 90);
  return `${start > 0 ? "..." : ""}${normalized.slice(start, end)}${end < normalized.length ? "..." : ""}`;
}

export function locateIndexedThreadItem(threadId: string, itemId: string) {
  const row = db.prepare("SELECT ordinal, turn_id FROM thread_records WHERE thread_id = ? AND record_id = ?")
    .get(threadId, itemId) as { ordinal?: number; turn_id?: string } | undefined;
  return row?.ordinal ? { ordinal: Number(row.ordinal), turnId: String(row.turn_id), cursor: encodeCursor(threadId, Number(row.ordinal) + 1) } : null;
}

/** Byte offset where an indexed record starts in its rollout (citations must precede it). */
export function indexedItemStartOffset(threadId: string, itemId: string): number | null {
  const row = db.prepare("SELECT start_offset FROM thread_records WHERE thread_id = ? AND record_id = ?")
    .get(threadId, itemId) as { start_offset?: number | bigint } | undefined;
  return row?.start_offset === undefined || row.start_offset === null ? null : Number(row.start_offset);
}

export function readIndexedThreadItem(filePath: string, threadId: string, itemId: string, options: { preferCall?: boolean; maxEndOffset?: number } = {}): Promise<JsonRecord | null> {
  return historyReads.run(() => warmThreadIndex(filePath, threadId), () => readIndexedThreadItemUnlocked(filePath, threadId, itemId, options));
}

async function readIndexedThreadItemUnlocked(filePath: string, threadId: string, itemId: string, options: { preferCall?: boolean; maxEndOffset?: number }): Promise<JsonRecord | null> {
  // Without sqlite_stat1 the OR form chose thread_records_offset_idx (thread_id=?) and fetched
  // every row of the thread (185 ms cold on a miss); two indexed probes take < 1 ms.
  const maxEnd = options.maxEndOffset ?? Number.MAX_SAFE_INTEGER;
  const row = db.prepare(`
    SELECT turn_id, start_offset, end_offset FROM (
      SELECT turn_id, start_offset, end_offset FROM thread_records WHERE thread_id = ? AND record_id = ? AND end_offset <= ?
      UNION ALL
      SELECT turn_id, start_offset, end_offset FROM thread_records WHERE thread_id = ? AND call_id = ? AND end_offset <= ?
    ) LIMIT 1
  `).get(threadId, itemId, maxEnd, threadId, itemId, maxEnd) as { turn_id?: string; start_offset?: number; end_offset?: number } | undefined;
  if (!row?.turn_id || row.start_offset === undefined || row.end_offset === undefined) return null;
  if (Number(row.end_offset) - Number(row.start_offset) > MAX_SINGLE_RECORD_BYTES) {
    throw new Error("Single history record exceeds safe preview size; original history is preserved.");
  }
  const parsed = await readThreadFromJsonl(filePath, threadId, undefined, {
    startOffset: Number(row.start_offset),
    endOffset: Number(row.end_offset),
    syntheticTurnId: String(row.turn_id)
  });
  const thread = parsed.thread as JsonRecord;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turnValue of turns) {
    const turn = turnValue as JsonRecord;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const call = options.preferCall ? items.find(value => (value as JsonRecord).type === "toolCall"
      && (String((value as JsonRecord).id ?? "") === itemId || (value as JsonRecord).callId === itemId)) : undefined;
    const item = call ?? items.find((value) => (value as JsonRecord).type === "toolCallOutput" && (value as JsonRecord).callId === itemId)
      ?? items.find((value) => String((value as JsonRecord).id ?? "") === itemId || (value as JsonRecord).callId === itemId);
    if (item && typeof item === "object") return item as JsonRecord;
  }
  return null;
}

export async function searchIndexedThreads(
  targets: Array<{ threadId: string; filePath: string }>,
  query: string,
  limit = 50
): Promise<IndexedSearchMatch[]> {
  let next = 0;
  const workers = Array.from({ length: Math.min(3, targets.length) }, async () => {
    for (;;) {
      const target = targets[next++];
      if (!target) return;
      await warmThreadIndex(target.filePath, target.threadId);
    }
  });
  await Promise.all(workers);
  const matches: IndexedSearchMatch[] = [];
  for (let start = 0; start < targets.length && matches.length < limit; start += 150) {
    const ids = targets.slice(start, start + 150).map((target) => target.threadId);
    if (!ids.length) continue;
    const placeholders = ids.map(() => "?").join(",");
    // No caller in production (chat search uses chat-search.sqlite); kept FTS-free so it
    // still works after thread_records_fts is dropped.
    const rows = db.prepare(`
          SELECT thread_id, turn_id, record_id, ordinal, search_text FROM thread_records
          WHERE kind IN ('user', 'agent') AND search_text LIKE ? AND thread_id IN (${placeholders})
          ORDER BY ordinal DESC LIMIT ?
        `).all(`%${query}%`, ...ids, limit - matches.length);
    for (const value of rows as Array<Record<string, unknown>>) {
      const threadId = String(value.thread_id);
      const ordinal = Number(value.ordinal);
      matches.push({
        threadId,
        turnId: String(value.turn_id),
        itemId: String(value.record_id),
        query,
        snippet: snippet(String(value.search_text ?? ""), query),
        cursor: encodeCursor(threadId, ordinal + 1),
        ordinal
      });
    }
  }
  return matches.slice(0, limit);
}
