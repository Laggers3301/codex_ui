/** Per-account upstream health counts for the admin diagnostics view, read from each
 *  account runtime's codex log database (CODEX_HOME/logs_2.sqlite):
 *    - capacity:   `codex_core::responses_retry` WARN rows whose error says "at capacity"
 *    - otherRetry: other `codex_core::responses_retry` rows (stream drops, compaction retries…)
 *    - success:    `codex_core::session::turn` "post sampling token usage" rows (one per finished sampling request)
 *
 *  node:sqlite is synchronous and runs on the web server's only event loop, so the scan is
 *  incremental (an id cursor per account, never rescanning rows), chunked by primary-key
 *  range with an adaptive chunk size, and yields to the event loop whenever a slice has used
 *  its time budget. It runs only on demand (admin view) and at most once per `minRefreshMs`.
 *  Connections are read-only and closed after every pass. */
import fs from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import path from "node:path";

export interface HealthCounts { capacity: number; otherRetry: number; success: number }
export interface PoolAccount { id: string; label?: string; kind?: string; codexHome: string; enabled?: boolean }
export interface AccountHealthSnapshot {
  accountId: string; label: string; kind: string; enabled: boolean;
  available: boolean; error: string | null;
  last15m: HealthCounts; last1h: HealthCounts; last24h: HealthCounts;
  lastCapacityAt: number | null; lastSuccessAt: number | null;
  /** Earliest time the counts cover (window start, or the oldest row codex kept). */
  coverageFrom: number | null;
  scannedAt: number | null;
  /** False while the first (backfill) pass has not reached the newest row yet. */
  complete: boolean;
}
export interface UpstreamHealthSnapshot { refreshedAt: number | null; scanning: boolean; accounts: AccountHealthSnapshot[] }

export const RETRY_TARGET = "codex_core::responses_retry";
export const TURN_TARGET = "codex_core::session::turn";
export const SUCCESS_MARK = "post sampling token usage";

const ROW_QUERY = `SELECT id, ts, target, CASE WHEN target = '${RETRY_TARGET}' THEN feedback_log_body END AS body
  FROM logs WHERE id > ? AND id <= ?
  AND ((target = '${RETRY_TARGET}' AND level = 'WARN')
    OR (target = '${TURN_TARGET}' AND instr(feedback_log_body, '${SUCCESS_MARK}') > 0))`;

export function classifyLogRow(target: string, body: string | null): keyof HealthCounts | null {
  if (target === RETRY_TARGET) return /at capacity/i.test(body ?? "") ? "capacity" : "otherRetry";
  if (target === TURN_TARGET) return "success";
  return null;
}

export function readPoolAccounts(poolFile: string | undefined): PoolAccount[] {
  if (!poolFile) return [];
  try {
    const config = JSON.parse(fs.readFileSync(poolFile, "utf8")) as { accounts?: Array<Partial<PoolAccount>> };
    return (config.accounts ?? [])
      .filter((account): account is PoolAccount => typeof account.id === "string" && typeof account.codexHome === "string" && !!account.id && !!account.codexHome)
      .map(account => ({ id: account.id, label: account.label, kind: account.kind, codexHome: account.codexHome, enabled: account.enabled }));
  } catch {
    return [];
  }
}

interface AccountState {
  account: PoolAccount;
  file: string;
  cursor: number;
  buckets: Map<number, HealthCounts>;
  lastCapacityAt: number | null;
  lastSuccessAt: number | null;
  coverageFrom: number | null;
  scannedAt: number | null;
  complete: boolean;
  error: string | null;
}

export interface UpstreamHealthOptions {
  poolFile?: string;
  /** Overrides the pool file (tests). */
  accounts?: () => PoolAccount[];
  now?: () => number;
  windowMs?: number;
  chunkRows?: number;
  minChunkRows?: number;
  maxChunkRows?: number;
  /** Target time for one chunk query; the chunk size adapts towards it. */
  chunkTargetMs?: number;
  /** Time a slice may run before yielding to the event loop. */
  sliceBudgetMs?: number;
  minRefreshMs?: number;
  yieldFn?: () => Promise<void>;
}

const emptyCounts = (): HealthCounts => ({ capacity: 0, otherRetry: 0, success: 0 });

export class UpstreamHealthScanner {
  private readonly states = new Map<string, AccountState>();
  private running: Promise<void> | null = null;
  private refreshedAt: number | null = null;
  private closed = false;
  private chunkRows: number;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly minChunkRows: number;
  private readonly maxChunkRows: number;
  private readonly chunkTargetMs: number;
  private readonly sliceBudgetMs: number;
  private readonly minRefreshMs: number;
  private readonly yieldFn: () => Promise<void>;
  /** Longest single chunk query seen (ms), exposed for verification. */
  maxChunkMs = 0;

  constructor(private readonly options: UpstreamHealthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.windowMs = options.windowMs ?? 24 * 60 * 60_000;
    this.chunkRows = options.chunkRows ?? 1_000;
    this.minChunkRows = options.minChunkRows ?? 100;
    this.maxChunkRows = options.maxChunkRows ?? 8_000;
    this.chunkTargetMs = options.chunkTargetMs ?? 8;
    this.sliceBudgetMs = options.sliceBudgetMs ?? 20;
    this.minRefreshMs = options.minRefreshMs ?? 30_000;
    this.yieldFn = options.yieldFn ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
  }

  get scanning(): boolean { return this.running !== null; }

  /** Starts (or joins) an incremental pass. Resolves when it finishes; callers may race it with a timeout. */
  refresh(force = false): Promise<void> {
    if (this.running) return this.running;
    if (this.closed || (!force && this.refreshedAt !== null && this.now() - this.refreshedAt < this.minRefreshMs)) return Promise.resolve();
    this.running = this.scanAll().finally(() => { this.running = null; this.refreshedAt = this.now(); });
    return this.running;
  }

  close(): void { this.closed = true; }

  snapshot(): UpstreamHealthSnapshot {
    const now = this.now();
    const sum = (state: AccountState, windowMs: number): HealthCounts => {
      const from = Math.floor((now - windowMs) / 60_000);
      const total = emptyCounts();
      for (const [minute, counts] of state.buckets) {
        if (minute < from) continue;
        total.capacity += counts.capacity; total.otherRetry += counts.otherRetry; total.success += counts.success;
      }
      return total;
    };
    return {
      refreshedAt: this.refreshedAt,
      scanning: this.scanning,
      accounts: [...this.states.values()].map(state => ({
        accountId: state.account.id,
        label: state.account.label || state.account.id,
        kind: state.account.kind || "chatgpt",
        enabled: state.account.enabled !== false,
        available: state.error === null && state.scannedAt !== null,
        error: state.error,
        last15m: sum(state, 15 * 60_000),
        last1h: sum(state, 60 * 60_000),
        last24h: sum(state, this.windowMs),
        lastCapacityAt: state.lastCapacityAt,
        lastSuccessAt: state.lastSuccessAt,
        coverageFrom: state.coverageFrom,
        scannedAt: state.scannedAt,
        complete: state.complete
      }))
    };
  }

  private accounts(): PoolAccount[] {
    return this.options.accounts ? this.options.accounts() : readPoolAccounts(this.options.poolFile);
  }

  private async scanAll(): Promise<void> {
    const accounts = this.accounts();
    const ids = new Set(accounts.map(account => account.id));
    for (const id of this.states.keys()) if (!ids.has(id)) this.states.delete(id);
    for (const account of accounts) {
      if (this.closed) return;
      let state = this.states.get(account.id);
      const file = path.join(account.codexHome, "logs_2.sqlite");
      if (!state || state.file !== file) {
        state = { account, file, cursor: -1, buckets: new Map(), lastCapacityAt: null, lastSuccessAt: null, coverageFrom: null, scannedAt: null, complete: false, error: null };
        this.states.set(account.id, state);
      }
      state.account = account;
      await this.scanAccount(state);
      await this.yieldFn(); // opening the next database starts a fresh slice
    }
  }

  private reset(state: AccountState): void {
    state.cursor = -1; state.buckets.clear(); state.lastCapacityAt = null; state.lastSuccessAt = null; state.coverageFrom = null; state.complete = false;
  }

  /** First id whose ts >= floorTs (binary search on the primary key; ~20 point reads). */
  private firstIdAtOrAfter(db: DatabaseSync, lo: number, hi: number, floorTs: number): number {
    const at = db.prepare("SELECT id, ts FROM logs WHERE id >= ? ORDER BY id LIMIT 1");
    let low = lo, high = hi + 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const row = at.get(mid) as { id: number; ts: number } | undefined;
      if (!row || Number(row.ts) >= floorTs) high = mid; else low = mid + 1;
    }
    return low;
  }

  private async scanAccount(state: AccountState): Promise<void> {
    let db: DatabaseSync | null = null;
    let sliceStarted = performance.now(); // open + bounds + boundary search count towards the first slice
    try {
      if (!fs.existsSync(state.file)) { state.error = "日志库不存在"; return; }
      db = new DatabaseSync(state.file, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 50");
      const now = this.now();
      const floorTs = Math.floor((now - this.windowMs) / 1000);
      // Separate single-ended lookups: SQLite only optimizes MIN()/MAX() to a B-tree seek when it is alone in the query.
      const lo = Number((db.prepare("SELECT id FROM logs ORDER BY id LIMIT 1").get() as { id: number } | undefined)?.id ?? 0);
      const hi = Number((db.prepare("SELECT id FROM logs ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined)?.id ?? 0);
      if (hi < state.cursor) this.reset(state); // log database was recreated
      const floorId = hi > 0 ? this.firstIdAtOrAfter(db, lo, hi, floorTs) : 0;
      if (state.cursor < floorId - 1) {
        // Nothing older than the window is needed; also covers the first pass.
        if (state.cursor >= 0) state.buckets.clear();
        state.cursor = floorId - 1;
        // Codex prunes its log database; when the oldest kept row is younger than the window, counts start there.
        const oldest = db.prepare("SELECT ts FROM logs WHERE id >= ? ORDER BY id LIMIT 1").get(lo) as { ts: number } | undefined;
        state.coverageFrom = Math.max(now - this.windowMs, oldest ? Number(oldest.ts) * 1000 : 0);
      }
      state.coverageFrom ??= now - this.windowMs;
      const select: StatementSync = db.prepare(ROW_QUERY);
      while (state.cursor < hi && !this.closed) {
        const end = Math.min(hi, state.cursor + this.chunkRows);
        const started = performance.now();
        const rows = select.all(state.cursor, end) as Array<{ id: number; ts: number; target: string; body: string | null }>;
        const elapsed = performance.now() - started;
        this.maxChunkMs = Math.max(this.maxChunkMs, elapsed);
        for (const row of rows) this.count(state, row);
        state.cursor = end;
        if (elapsed > this.chunkTargetMs * 2) this.chunkRows = Math.max(this.minChunkRows, Math.floor(this.chunkRows / 2));
        else if (elapsed < this.chunkTargetMs / 2) this.chunkRows = Math.min(this.maxChunkRows, this.chunkRows * 2);
        if (performance.now() - sliceStarted >= this.sliceBudgetMs) {
          await this.yieldFn();
          sliceStarted = performance.now();
        }
      }
      state.complete = state.cursor >= hi;
      state.scannedAt = now;
      state.error = null;
      this.prune(state, now);
    } catch (error) {
      state.error = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }

  private count(state: AccountState, row: { ts: number; target: string; body: string | null }): void {
    const kind = classifyLogRow(row.target, row.body);
    if (!kind) return;
    const at = Number(row.ts) * 1000;
    const minute = Math.floor(at / 60_000);
    const counts = state.buckets.get(minute) ?? emptyCounts();
    counts[kind] += 1;
    state.buckets.set(minute, counts);
    if (kind === "capacity") state.lastCapacityAt = Math.max(state.lastCapacityAt ?? 0, at);
    if (kind === "success") state.lastSuccessAt = Math.max(state.lastSuccessAt ?? 0, at);
  }

  private prune(state: AccountState, now: number): void {
    const from = Math.floor((now - this.windowMs) / 60_000);
    for (const minute of state.buckets.keys()) if (minute < from) state.buckets.delete(minute);
    if (state.coverageFrom !== null) state.coverageFrom = Math.max(state.coverageFrom, now - this.windowMs);
  }
}
