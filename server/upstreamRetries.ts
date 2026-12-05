/** Follows each account runtime's codex log database (CODEX_HOME/logs_2.sqlite)
 * for upstream retry warnings. Codex writes "retrying sampling request" and
 * "remote compaction ... retrying" only there (not to stderr), and then waits
 * minutes before retrying. The web console uses this to (a) tell the user what
 * is happening and (b) keep the no-progress watchdog from killing a turn that
 * is merely waiting for a scheduled retry. */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { diagnostics } from "./diagnosticsRecorder.js";

export interface UpstreamRetry {
  accountId: string;
  turnId: string;
  kind: "sampling" | "compact";
  retries: number | null;
  maxRetries: number | null;
  delayMs: number | null;
  reason: string;
  at: number;
}

const SAMPLING = /retrying sampling request \((\d+)\/(\d+) in ([\d.]+)(ms|s)\)/;
const COMPACT = /remote compaction[^\n]*?(?:failed|retrying)/;

export function parseRetryLog(body: string, accountId: string, at: number): UpstreamRetry | null {
  const text = body.replace(/\s+/g, " ");
  const turn = /\bturn_id=([0-9a-f-]{36})/.exec(text);
  if (!turn) return null;
  const sampling = SAMPLING.exec(text);
  const compact = !sampling && COMPACT.test(text);
  if (!sampling && !compact) return null;
  const retries = /\bretries=(\d+)/.exec(text);
  const max = /\bmax_retries=(\d+)/.exec(text);
  const reason = /\b(?:sampling_error|compact_error)=(.+)$/.exec(text)?.[1]?.trim() ?? "";
  return {
    accountId,
    turnId: turn[1],
    kind: sampling ? "sampling" : "compact",
    retries: retries ? Number(retries[1]) : sampling ? Number(sampling[1]) : null,
    maxRetries: max ? Number(max[1]) : sampling ? Number(sampling[2]) : null,
    delayMs: sampling ? Math.round(Number(sampling[3]) * (sampling[4] === "ms" ? 1 : 1000)) : null,
    reason: reason.slice(0, 300),
    at,
  };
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

interface Source { accountId: string; file: string; db: DatabaseSync | null; lastId: number; failedAt: number }

export class UpstreamRetryMonitor {
  private readonly sources = new Map<string, Source>();
  private accountsReadAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly poolFile: string | undefined, private readonly onRetry: (retry: UpstreamRetry) => void) {}

  start(intervalMs = 10_000): void {
    if (!this.poolFile || this.timer) return;
    this.timer = setInterval(() => this.poll(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const source of this.sources.values()) try { source.db?.close(); } catch { /* ignore */ }
    this.sources.clear();
  }

  private refreshAccounts(): void {
    if (Date.now() - this.accountsReadAt < 60_000) return;
    this.accountsReadAt = Date.now();
    try {
      const config = JSON.parse(fs.readFileSync(this.poolFile!, "utf8")) as { accounts?: Array<{ id?: string; codexHome?: string }> };
      for (const account of config.accounts ?? []) {
        if (!account.id || !account.codexHome || this.sources.has(account.id)) continue;
        this.sources.set(account.id, { accountId: account.id, file: path.join(account.codexHome, "logs_2.sqlite"), db: null, lastId: -1, failedAt: 0 });
      }
    } catch { /* keep previous list */ }
  }

  poll(): void {
    this.refreshAccounts();
    for (const source of this.sources.values()) {
      try {
        if (!source.db) {
          if (Date.now() - source.failedAt < 5 * 60_000 || !fs.existsSync(source.file)) continue;
          source.db = new DatabaseSync(source.file, { readOnly: true });
          source.db.exec("PRAGMA busy_timeout = 50");
          if (source.lastId < 0) source.lastId = Number((source.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM logs").get() as { id: number }).id);
        }
        const top = Number((source.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM logs").get() as { id: number }).id);
        if (top < source.lastId) source.lastId = top; // log database was recreated
        const rows = source.db.prepare("SELECT id, ts, feedback_log_body AS body FROM logs WHERE id > ? AND id <= ? AND level = 'WARN' AND target = 'codex_core::responses_retry' ORDER BY id LIMIT 200")
          .all(source.lastId, top) as Array<{ id: number; ts: number; body: string | null }>;
        for (const row of rows) {
          const retry = parseRetryLog(String(row.body ?? ""), source.accountId, Number(row.ts) * 1000);
          if (!retry) continue;
          recordUpstreamRetry(retry);
          this.onRetry(retry);
        }
        source.lastId = rows.length === 200 ? Number(rows[rows.length - 1].id) : top;
      } catch {
        try { source.db?.close(); } catch { /* ignore */ }
        source.db = null;
        source.failedAt = Date.now();
      }
    }
  }
}
