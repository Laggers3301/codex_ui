/** In-memory ring buffers behind the admin diagnostics view. Everything here is
 *  bounded (count and age), synchronous and O(1) to record, so the hot paths that
 *  feed it (SQL wrapper, watchdog, retry monitor) are not slowed down. Data covers
 *  the current process only; it is not persisted across restarts. */

export const DIAGNOSTICS_RETENTION_MS = 24 * 60 * 60_000;

export interface LoopStallEvent { at: number; maxMs: number; p99Ms: number }
export interface SlowSqlEvent { at: number; op: string; ms: number; sql: string }
export interface UpstreamRetryEvent { at: number; accountId: string; turnId: string; kind: string; retries: number | null; maxRetries: number | null; delayMs: number | null; capacity: boolean }
export interface AutoInterruptEvent {
  at: number; userId: string; accountId: string | null; threadId: string; turnId: string; code: string;
  silentForMs: number; phase: string; lastProgressMethod?: string | null; upstreamRetry?: string; compactError?: string;
}
export interface TurnFailureEvent { at: number; userId: string; accountId: string | null; threadId: string; turnId: string; code: string; title: string }
/** How one capacity fast retry (pool interrupt + hidden continuation turn) ended.
 *  connected: the continuation got a model response; capacity_again: it hit "at capacity" first;
 *  failed: the continuation turn ended in an error; start_failed / interrupt_failed: the pool could not
 *  start the continuation or stop the waiting turn; stopped / preempted / turn_completed: the user, another
 *  turn or Codex itself got there first. */
export type FastRetryOutcome = "pending" | "connected" | "capacity_again" | "failed" | "start_failed" | "interrupt_failed" | "stopped" | "preempted" | "turn_completed";
export interface FastRetryEvent {
  at: number; accountId: string; userId: string; threadId: string; turnId: string;
  attempt: number; maxAttempts: number; waitMs: number; serverDelayMs: number | null;
  outcome: FastRetryOutcome; newTurnId?: string; resolvedAt?: number;
  model?: string; stage?: "sampling" | "compact";
  /** Whether the continuation ran on the same account or was moved (capacityFastRetry.ts maybeSwitchAccount). */
  switch?: "same" | "switched"; targetAccountId?: string; switchReason?: string; failover?: "unavailable" | "failed";
}
export interface FastRetrySummary { attempts: number; connected: number; capacityAgain: number; failed: number; other: number; pending: number; successRate: number | null }

export interface SlowSqlGroup { op: string; sql: string; count: number; maxMs: number; avgMs: number; lastAt: number }

/** Collapses literals so the same statement with different values lands in one group. */
export function normalizeSql(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, "(?…)")
    .trim()
    .slice(0, 160);
}

class Ring<T extends { at: number }> {
  readonly items: T[] = [];
  constructor(private readonly cap: number, private readonly maxAgeMs = DIAGNOSTICS_RETENTION_MS) {}
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.cap) this.items.splice(0, this.items.length - this.cap);
    this.prune(item.at);
  }
  prune(now: number): void {
    let drop = 0;
    while (drop < this.items.length && this.items[drop].at < now - this.maxAgeMs) drop += 1;
    if (drop) this.items.splice(0, drop);
  }
  since(from: number): T[] {
    return this.items.filter(item => item.at >= from);
  }
  latest(limit: number): T[] {
    return this.items.slice(-limit).reverse();
  }
  clear(): void { this.items.length = 0; }
}

export class DiagnosticsRecorder {
  readonly startedAt: number;
  private readonly stalls = new Ring<LoopStallEvent>(20_000);
  private readonly slowSql = new Ring<SlowSqlEvent>(5_000);
  private readonly upstreamRetries = new Ring<UpstreamRetryEvent>(500);
  private readonly autoInterrupts = new Ring<AutoInterruptEvent>(200);
  private readonly turnFailures = new Ring<TurnFailureEvent>(200);
  private readonly fastRetries = new Ring<FastRetryEvent>(500);

  constructor(now = Date.now()) { this.startedAt = now; }

  /** Accepts the JSON lines written by dbDiagnostics (`event-loop-stall`, `slow-sql`); ignores anything else. */
  recordLogLine(line: string, now = Date.now()): void {
    if (!line.startsWith("{")) return;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (event.event === "event-loop-stall") {
      this.stalls.push({ at: now, maxMs: Number(event.maxMs) || 0, p99Ms: Number(event.p99Ms) || 0 });
    } else if (event.event === "slow-sql") {
      this.slowSql.push({ at: now, op: String(event.op ?? "?"), ms: Number(event.ms) || 0, sql: String(event.sql ?? "") });
    }
  }

  recordUpstreamRetry(event: UpstreamRetryEvent): void { this.upstreamRetries.push(event); }
  recordAutoInterrupt(event: AutoInterruptEvent): void { this.autoInterrupts.push(event); }
  recordTurnFailure(event: TurnFailureEvent): void { this.turnFailures.push(event); }
  /** Returns the stored event: its outcome is filled in later, when the continuation turn settles. */
  recordFastRetry(event: FastRetryEvent): FastRetryEvent { this.fastRetries.push(event); return event; }

  stallSummary(windowMs: number, now = Date.now()): { count: number; maxMs: number; lastAt: number | null } {
    const events = this.stalls.since(now - windowMs);
    return {
      count: events.length,
      maxMs: events.reduce((max, event) => Math.max(max, event.maxMs), 0),
      lastAt: events.at(-1)?.at ?? null
    };
  }

  recentStalls(limit = 10): LoopStallEvent[] { return this.stalls.latest(limit); }

  slowSqlGroups(windowMs: number, limit = 20, now = Date.now()): { total: number; groups: SlowSqlGroup[] } {
    const groups = new Map<string, { op: string; sql: string; count: number; maxMs: number; totalMs: number; lastAt: number }>();
    const events = this.slowSql.since(now - windowMs);
    for (const event of events) {
      const sql = normalizeSql(event.sql);
      const key = `${event.op}\u0000${sql}`;
      const group = groups.get(key) ?? { op: event.op, sql, count: 0, maxMs: 0, totalMs: 0, lastAt: 0 };
      group.count += 1;
      group.maxMs = Math.max(group.maxMs, event.ms);
      group.totalMs += event.ms;
      group.lastAt = Math.max(group.lastAt, event.at);
      groups.set(key, group);
    }
    return {
      total: events.length,
      groups: [...groups.values()]
        .sort((left, right) => right.totalMs - left.totalMs || right.count - left.count)
        .slice(0, limit)
        .map(({ totalMs, ...group }) => ({ ...group, avgMs: Math.round(totalMs / group.count) }))
    };
  }

  recentUpstreamRetries(limit = 30): UpstreamRetryEvent[] { return this.upstreamRetries.latest(limit); }
  recentAutoInterrupts(limit = 30): AutoInterruptEvent[] { return this.autoInterrupts.latest(limit); }
  recentTurnFailures(limit = 30): TurnFailureEvent[] { return this.turnFailures.latest(limit); }
  autoInterruptCount(windowMs: number, now = Date.now()): number { return this.autoInterrupts.since(now - windowMs).length; }
  recentFastRetries(limit = 30): FastRetryEvent[] { return this.fastRetries.latest(limit); }

  /** Success rate = continuations that got a model response / those that got an answer either way
   *  (response, "at capacity" again, or an error). User stops and turns that finished on their own
   *  say nothing about upstream capacity and are counted under `other`. */
  fastRetrySummary(windowMs: number, now = Date.now()): FastRetrySummary {
    const summary: FastRetrySummary = { attempts: 0, connected: 0, capacityAgain: 0, failed: 0, other: 0, pending: 0, successRate: null };
    for (const event of this.fastRetries.since(now - windowMs)) {
      summary.attempts += 1;
      if (event.outcome === "connected") summary.connected += 1;
      else if (event.outcome === "capacity_again") summary.capacityAgain += 1;
      else if (event.outcome === "failed" || event.outcome === "start_failed" || event.outcome === "interrupt_failed") summary.failed += 1;
      else if (event.outcome === "pending") summary.pending += 1;
      else summary.other += 1;
    }
    const decided = summary.connected + summary.capacityAgain + summary.failed;
    summary.successRate = decided ? Math.round(summary.connected / decided * 1000) / 1000 : null;
    return summary;
  }

  clear(): void {
    for (const ring of [this.stalls, this.slowSql, this.upstreamRetries, this.autoInterrupts, this.turnFailures, this.fastRetries] as Array<Ring<{ at: number }>>) ring.clear();
  }
}

/** Process-wide recorder used by the server. Tests construct their own. */
export const diagnostics = new DiagnosticsRecorder();

/** Drop-in `log` for installSqlDiagnostics: keeps the existing console line and records the event. */
export function diagnosticLogSink(line: string): void {
  console.warn(line);
  diagnostics.recordLogLine(line);
}
