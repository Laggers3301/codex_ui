/** Durable record of every capacity fast retry, for deciding later whether switching accounts pays off.
 *
 * <dataDir>/capacity-retries.jsonl, one JSON object per line, rotated at 10 MiB into .1 … .4
 * (at most 5 files). Two record types:
 *   - fast_retry: written when a fast retry's outcome is known (connected, capacity_again, failed, …):
 *     when, conversation, user, the account that failed, model, stage, attempt, whether the
 *     continuation ran on the same account or was switched (and where, and why), outcome, wait.
 *   - first_usage: the token usage of the continuation's first finished request (input tokens and
 *     the cached share), same and switched alike, to compare the prompt cache on both paths.
 * scripts/report-capacity-retries.mjs summarises the files; the admin diagnostics view shows
 * same-account vs switched success rates for 24 hours and 7 days from them. */
import fs from "node:fs";
import path from "node:path";

export const CAPACITY_RETRY_LOG_NAME = "capacity-retries.jsonl";
export const CAPACITY_RETRY_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const CAPACITY_RETRY_LOG_FILES = 5;

export type RetrySwitch = "same" | "switched";
export interface CapacityRetryRecord {
  type: "fast_retry";
  at: number; resolvedAt: number;
  threadId: string; turnId: string; newTurnId?: string; userId: string;
  /** The account that answered "at capacity". */
  accountId: string;
  model?: string; stage?: string;
  attempt: number; maxAttempts: number;
  switch: RetrySwitch;
  targetAccountId?: string;
  switchReason?: string;
  /** A switch was due but there was no account to move to, or the move failed. */
  failover?: "unavailable" | "failed";
  outcome: string;
  waitMs: number; serverDelayMs: number | null;
}
export interface CapacityFirstUsageRecord {
  type: "first_usage";
  at: number; threadId: string; turnId: string; accountId: string; attempt: number; switch: RetrySwitch;
  inputTokens: number; cachedInputTokens: number; outputTokens: number | null;
}
export type CapacityRetryLogRecord = CapacityRetryRecord | CapacityFirstUsageRecord;

export class CapacityRetryLog {
  constructor(readonly file: string, private readonly maxBytes = CAPACITY_RETRY_LOG_MAX_BYTES, private readonly files = CAPACITY_RETRY_LOG_FILES) {}

  /** Synchronous and small (a few lines a minute at most); never throws into the retry path. */
  append(record: CapacityRetryLogRecord): void {
    try {
      const line = `${JSON.stringify(record)}\n`;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const size = fs.statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) this.rotate();
      fs.appendFileSync(this.file, line, { mode: 0o600 });
    } catch (error) {
      console.warn("[capacity.retry_log]", JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  }

  private rotate(): void {
    fs.rmSync(`${this.file}.${this.files - 1}`, { force: true });
    for (let index = this.files - 2; index >= 1; index -= 1) {
      if (fs.existsSync(`${this.file}.${index}`)) fs.renameSync(`${this.file}.${index}`, `${this.file}.${index + 1}`);
    }
    fs.renameSync(this.file, `${this.file}.1`);
  }
}

/** Records at or after `since`, oldest file first; files last written before `since` are not read. */
export function readCapacityRetryLog(file: string, since: number, files = CAPACITY_RETRY_LOG_FILES): CapacityRetryLogRecord[] {
  const records: CapacityRetryLogRecord[] = [];
  for (let index = files - 1; index >= 0; index -= 1) {
    const name = index ? `${file}.${index}` : file;
    const stat = fs.statSync(name, { throwIfNoEntry: false });
    if (!stat || stat.mtimeMs < since) continue;
    for (const line of fs.readFileSync(name, "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const record = JSON.parse(line) as CapacityRetryLogRecord;
        if (typeof record.at === "number" && record.at >= since) records.push(record);
      } catch { /* a torn last line */ }
    }
  }
  return records;
}

export interface RetryPathSummary { attempts: number; connected: number; capacityAgain: number; failed: number; other: number; successRate: number | null }
export interface CapacityRetryWindowSummary {
  same: RetryPathSummary;
  switched: RetryPathSummary;
  /** Fast retries that moved the conversation. */
  switches: number;
  /** Switches that were due but found no account (or whose move failed). */
  unavailable: number;
  firstUsage: Record<RetrySwitch, { requests: number; inputTokens: number; cachedInputTokens: number; cacheHitRate: number | null }>;
}

const emptyPath = (): RetryPathSummary => ({ attempts: 0, connected: 0, capacityAgain: 0, failed: 0, other: 0, successRate: null });

/** Same success definition as DiagnosticsRecorder.fastRetrySummary: connected / (connected + capacity_again + failed). */
export function summarizeCapacityRetries(records: readonly CapacityRetryLogRecord[], since: number): CapacityRetryWindowSummary {
  const summary: CapacityRetryWindowSummary = { same: emptyPath(), switched: emptyPath(), switches: 0, unavailable: 0,
    firstUsage: { same: { requests: 0, inputTokens: 0, cachedInputTokens: 0, cacheHitRate: null }, switched: { requests: 0, inputTokens: 0, cachedInputTokens: 0, cacheHitRate: null } } };
  for (const record of records) {
    if (record.at < since) continue;
    if (record.type === "first_usage") {
      const usage = summary.firstUsage[record.switch === "switched" ? "switched" : "same"];
      usage.requests += 1;
      usage.inputTokens += record.inputTokens;
      usage.cachedInputTokens += record.cachedInputTokens;
      continue;
    }
    if (record.type !== "fast_retry") continue;
    const target = record.switch === "switched" ? summary.switched : summary.same;
    if (record.switch === "switched") summary.switches += 1;
    if (record.failover) summary.unavailable += 1;
    target.attempts += 1;
    if (record.outcome === "connected") target.connected += 1;
    else if (record.outcome === "capacity_again") target.capacityAgain += 1;
    else if (record.outcome === "failed" || record.outcome === "start_failed" || record.outcome === "interrupt_failed") target.failed += 1;
    else target.other += 1;
  }
  for (const pathSummary of [summary.same, summary.switched]) {
    const decided = pathSummary.connected + pathSummary.capacityAgain + pathSummary.failed;
    pathSummary.successRate = decided ? Math.round(pathSummary.connected / decided * 1000) / 1000 : null;
  }
  for (const usage of Object.values(summary.firstUsage)) {
    usage.cacheHitRate = usage.inputTokens ? Math.round(usage.cachedInputTokens / usage.inputTokens * 1000) / 1000 : null;
  }
  return summary;
}

/** Token usage of a request, from a thread/tokenUsage/updated notification (camelCase or snake_case). */
export function lastRequestUsage(params: Record<string, unknown>): { inputTokens: number; cachedInputTokens: number; outputTokens: number | null } | null {
  const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const info = record(params.tokenUsage ?? params.token_usage ?? params.info);
  const last = record(info.last ?? info.lastTokenUsage ?? info.last_token_usage);
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const inputTokens = number(last.inputTokens ?? last.input_tokens);
  if (inputTokens === null) return null;
  return { inputTokens, cachedInputTokens: number(last.cachedInputTokens ?? last.cached_input_tokens) ?? 0, outputTokens: number(last.outputTokens ?? last.output_tokens) };
}
