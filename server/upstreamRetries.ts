/** Follows each account runtime's codex log database (CODEX_HOME/logs_2.sqlite)
 * for upstream retry warnings. Codex writes "retrying sampling request" and
 * "remote compaction ... retrying" (up to 0.175), or "retrying response stream"
 * with the delay and error kind (0.177), only there (not to stderr), and then
 * waits minutes before retrying. RetryNoticeCheck notices when that stops working. The web console uses this to (a) tell the user what
 * is happening and (b) keep the no-progress watchdog from killing a turn that
 * is merely waiting for a scheduled retry. */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { diagnostics } from "./diagnosticsRecorder.js";

export interface UpstreamRetry {
  accountId: string;
  /** Pool entry kind ("codex-account" when the pool file leaves it out, "api-provider" for API keys). */
  accountKind?: string;
  turnId: string;
  kind: "sampling" | "compact";
  retries: number | null;
  maxRetries: number | null;
  delayMs: number | null;
  reason: string;
  at: number;
}

// Codex up to 0.175: "retrying sampling request (1/5 in 323.9s)... sampling_error=<message>" and
// "remote compaction ... failed; retrying ... compact_error=<message>".
const SAMPLING = /retrying sampling request \((\d+)\/(\d+) in ([\d.]+)(ms|s)\)/;
const COMPACT = /remote compaction[^\n]*?(?:failed|retrying)/;
// Codex 0.177+: one record for every request kind, no message text, only the error kind:
// "retrying response stream turn_id=… request=Sampling retries=1 max_retries=5 delay=372.99s error_kind="server_overloaded"".
const STREAM = /retrying response stream\b/;
/** Codex's text for each error kind it names (CodexErr Display), so readers keep matching on the message. */
const ERROR_KIND_TEXT: Record<string, string> = {
  server_overloaded: "Selected model is at capacity. Please try a different model.",
  policy_capacity_unavailable: "Policy-restricted capacity is unavailable. Please try again later.",
};

const durationMs = (value: string, unit: string): number => Math.round(Number(value) * (unit === "ms" ? 1 : 1000));

export function parseRetryLog(body: string, accountId: string, at: number): UpstreamRetry | null {
  const text = body.replace(/\s+/g, " ");
  const turn = /\bturn_id=([0-9a-f-]{36})/.exec(text);
  if (!turn) return null;
  const retries = /\bretries=(\d+)/.exec(text);
  const max = /\bmax_retries=(\d+)/.exec(text);
  const stream = STREAM.exec(text);
  if (stream) {
    const tail = text.slice(stream.index);
    const request = /\brequest=([\w:]+)/.exec(tail)?.[1] ?? "";
    const delay = /\bdelay=([\d.]+)(ms|s)\b/.exec(tail);
    const kind = /^"?([\w-]+)"?/.exec(/\berror_kind=(\S+)/.exec(tail)?.[1] ?? "")?.[1] ?? "";
    const message = /\berror="((?:[^"\\]|\\.)*)"/.exec(tail)?.[1];
    return {
      accountId,
      turnId: turn[1],
      kind: /compact/i.test(request) ? "compact" : "sampling",
      retries: retries ? Number(retries[1]) : null,
      maxRetries: max ? Number(max[1]) : null,
      delayMs: delay ? durationMs(delay[1], delay[2]) : null,
      reason: (ERROR_KIND_TEXT[kind] ?? message ?? (kind ? `error_kind=${kind}` : "")).slice(0, 300),
      at,
    };
  }
  const sampling = SAMPLING.exec(text);
  const compact = !sampling && COMPACT.test(text);
  if (!sampling && !compact) return null;
  const reason = /\b(?:sampling_error|compact_error)=(.+)$/.exec(text)?.[1]?.trim() ?? "";
  return {
    accountId,
    turnId: turn[1],
    kind: sampling ? "sampling" : "compact",
    retries: retries ? Number(retries[1]) : sampling ? Number(sampling[1]) : null,
    maxRetries: max ? Number(max[1]) : sampling ? Number(sampling[2]) : null,
    delayMs: sampling ? durationMs(sampling[3], sampling[4]) : null,
    reason: reason.slice(0, 300),
    at,
  };
}

/** Codex's own notice of a retry it scheduled: app-server `error` with willRetry, message "Reconnecting... 1/5",
 *  codexErrorInfo "serverOverloaded" and the upstream text in additionalDetails (0.177). */
export interface RetryNotice { accountId: string; turnId: string; retries: number | null; maxRetries: number | null; capacity: boolean; reason: string; at: number }

export function parseRetryNotification(envelope: { method?: string; params?: unknown }, accountId: string | null, at: number): RetryNotice | null {
  if (envelope.method !== "error" || !accountId) return null;
  const params = (envelope.params && typeof envelope.params === "object" ? envelope.params : {}) as Record<string, unknown>;
  if (params.willRetry !== true || typeof params.turnId !== "string" || !params.turnId) return null;
  const error = (params.error && typeof params.error === "object" ? params.error : {}) as Record<string, unknown>;
  const message = typeof error.message === "string" ? error.message : "";
  const details = typeof error.additionalDetails === "string" ? error.additionalDetails : "";
  const count = /(\d+)\s*\/\s*(\d+)/.exec(message);
  const reason = details || message;
  return {
    accountId, turnId: params.turnId, at,
    retries: count ? Number(count[1]) : null, maxRetries: count ? Number(count[2]) : null,
    capacity: error.codexErrorInfo === "serverOverloaded" || /at capacity/i.test(reason),
    reason: reason.slice(0, 300),
  };
}

/** Assumed wait behind a capacity notice that has no log record: Codex waited 308–392 s in every 0.177 retry seen. */
export const NOTICE_ASSUMED_DELAY_MS = 300_000;

/**
 * Watches Codex's capacity retry notices for one that the log reader never reports, which means
 * Codex changed its log format again (0.177 did, and the fast retry silently stopped). After
 * `graceMs` without a matching record (same turn and attempt) it calls `onMissing`, which logs
 * the gap and hands the notice on as a stand-in record with NOTICE_ASSUMED_DELAY_MS.
 */
export class RetryNoticeCheck {
  private readonly recorded = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(private readonly onMissing: (notice: RetryNotice) => void, private readonly graceMs = 15_000) {}

  private static key(turnId: string, retries: number | null): string { return `${turnId}:${retries ?? "?"}`; }

  /** Every record the log reader produced. */
  record(retry: UpstreamRetry): void {
    const key = RetryNoticeCheck.key(retry.turnId, retry.retries);
    this.recorded.delete(key); this.recorded.set(key, retry.at);
    if (this.recorded.size > 2_000) this.recorded.delete(this.recorded.keys().next().value!);
  }

  /** True when the log reader already reported this attempt of this turn. */
  has(turnId: string, retries: number | null): boolean { return this.recorded.has(RetryNoticeCheck.key(turnId, retries)); }

  notice(notice: RetryNotice): void {
    if (!notice.capacity) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.has(notice.turnId, notice.retries)) {
        try { this.onMissing(notice); } catch (error) { console.warn("[turn.upstream_retry.notice_error]", error instanceof Error ? error.message : String(error)); }
      }
    }, this.graceMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  stop(): void { for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); }
}

export function upstreamRetryMessage(retry: UpstreamRetry, now = Date.now()): string {
  const capacity = /at capacity/i.test(retry.reason);
  const cause = capacity ? "OpenAI 服务端返回「模型容量不足」(Selected model is at capacity)" : `上游连接失败（${retry.reason || "未知原因"}）`;
  const what = retry.kind === "compact" ? "上下文压缩" : "模型请求";
  const attempt = retry.retries !== null && retry.maxRetries !== null ? `第 ${retry.retries}/${retry.maxRetries} 次` : "";
  const waitLeft = retry.delayMs !== null ? Math.max(0, retry.at + retry.delayMs - now) : null;
  const when = waitLeft === null ? "稍后" : waitLeft < 60_000 ? "即将" : `约 ${Math.ceil(waitLeft / 60_000)} 分钟后`;
  return `${what}遇到${cause}，Codex 将在${when}自动重试（${attempt}）。这是官方服务端繁忙，不是会话本身的问题；请不要中断，若长时间失败可换一个模型。`;
}

/** Keeps the latest retries (no reason text, which can echo upstream payloads) for the admin diagnostics view. */
export function recordUpstreamRetry(retry: UpstreamRetry, recorder = diagnostics): void {
  recorder.recordUpstreamRetry({
    at: retry.at, accountId: retry.accountId, turnId: retry.turnId, kind: retry.kind,
    retries: retry.retries, maxRetries: retry.maxRetries, delayMs: retry.delayMs, capacity: /at capacity/i.test(retry.reason)
  });
}

interface Source {
  accountId: string; kind: string; file: string; db: DatabaseSync | null;
  /** Prepared once per connection; the connection stays open between polls. */
  top: StatementSync | null; rows: StatementSync | null;
  lastId: number; failedAt: number;
}

export interface RetryMonitorSchedule {
  /** Every account is read at least this often (the previous fixed interval). */
  idleIntervalMs?: number;
  /** While `activeAccounts` names accounts with a running turn, those are read this often. */
  activeIntervalMs?: number;
  activeAccounts?: () => Iterable<string>;
}

/** What socket.ts needs from the monitor; tests substitute a fake. */
export interface RetryMonitorLike { start(schedule?: number | RetryMonitorSchedule): void; stop(): void }

const TOP_QUERY = "SELECT COALESCE(MAX(id), 0) AS id FROM logs";
const ROWS_QUERY = "SELECT id, ts, feedback_log_body AS body FROM logs WHERE id > ? AND id <= ? AND level = 'WARN' AND target = 'codex_core::responses_retry' ORDER BY id LIMIT 200";

export class UpstreamRetryMonitor implements RetryMonitorLike {
  private readonly sources = new Map<string, Source>();
  private accountsReadAt = 0;
  private fullPollAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly poolFile: string | undefined, private readonly onRetry: (retry: UpstreamRetry) => void) {}

  /** A number keeps the old fixed-interval behaviour. With `activeAccounts`, the timer runs at the
   *  active interval but only reads the accounts that currently have a running turn, and still reads
   *  every account once per idle interval. Each read is two indexed queries on an open read-only
   *  connection, so the shorter interval costs little. */
  start(schedule: number | RetryMonitorSchedule = 10_000): void {
    if (!this.poolFile || this.timer) return;
    const options = typeof schedule === "number" ? { idleIntervalMs: schedule } : schedule;
    const idleMs = options.idleIntervalMs ?? 10_000;
    const activeAccounts = options.activeAccounts;
    const tickMs = activeAccounts ? Math.min(idleMs, options.activeIntervalMs ?? 2_500) : idleMs;
    this.timer = setInterval(() => this.tick(idleMs, activeAccounts), tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const source of this.sources.values()) this.close(source);
    this.sources.clear();
  }

  tick(idleMs: number, activeAccounts?: () => Iterable<string>, now = Date.now()): void {
    // A little slack so a tick that fires a few ms early does not skip a full read.
    if (now - this.fullPollAt >= idleMs - 100) {
      this.fullPollAt = now;
      this.poll();
      return;
    }
    if (!activeAccounts) return;
    const active = new Set(activeAccounts());
    if (active.size) this.poll(active);
  }

  private refreshAccounts(): void {
    if (Date.now() - this.accountsReadAt < 60_000) return;
    this.accountsReadAt = Date.now();
    try {
      const config = JSON.parse(fs.readFileSync(this.poolFile!, "utf8")) as { accounts?: Array<{ id?: string; codexHome?: string; kind?: string }> };
      for (const account of config.accounts ?? []) {
        if (!account.id || !account.codexHome || this.sources.has(account.id)) continue;
        this.sources.set(account.id, { accountId: account.id, kind: account.kind === "api-provider" ? "api-provider" : "codex-account",
          file: path.join(account.codexHome, "logs_2.sqlite"), db: null, top: null, rows: null, lastId: -1, failedAt: 0 });
      }
    } catch { /* keep previous list */ }
  }

  private close(source: Source): void {
    try { source.db?.close(); } catch { /* ignore */ }
    source.db = null; source.top = null; source.rows = null;
  }

  poll(only?: ReadonlySet<string>): void {
    this.refreshAccounts();
    for (const source of this.sources.values()) {
      if (only && !only.has(source.accountId)) continue;
      try {
        if (!source.db) {
          if (Date.now() - source.failedAt < 5 * 60_000 || !fs.existsSync(source.file)) continue;
          source.db = new DatabaseSync(source.file, { readOnly: true });
          source.db.exec("PRAGMA busy_timeout = 50");
          source.top = source.db.prepare(TOP_QUERY);
          source.rows = source.db.prepare(ROWS_QUERY);
          if (source.lastId < 0) source.lastId = Number((source.top.get() as { id: number }).id);
        }
        const top = Number((source.top!.get() as { id: number }).id);
        if (top < source.lastId) source.lastId = top; // log database was recreated
        if (top === source.lastId) continue;
        const rows = source.rows!.all(source.lastId, top) as Array<{ id: number; ts: number; body: string | null }>;
        for (const row of rows) {
          const retry = parseRetryLog(String(row.body ?? ""), source.accountId, Number(row.ts) * 1000);
          if (!retry) continue;
          retry.accountKind = source.kind;
          recordUpstreamRetry(retry);
          // A failing consumer must not look like a broken log database (which pauses the account for 5 min).
          try { this.onRetry(retry); } catch (error) { console.warn("[turn.upstream_retry.consumer_error]", error instanceof Error ? error.message : String(error)); }
        }
        source.lastId = rows.length === 200 ? Number(rows[rows.length - 1].id) : top;
      } catch {
        this.close(source);
        source.failedAt = Date.now();
      }
    }
  }
}
