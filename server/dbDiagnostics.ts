import { DatabaseSync, StatementSync } from "node:sqlite";
import { monitorEventLoopDelay } from "node:perf_hooks";

/** node:sqlite is synchronous, so one slow statement freezes every request behind it. This makes that visible:
 *  a log line for any statement slower than `slowMs`, and one for any window in which the event loop stalled for
 *  longer than `stallMs`. Silent otherwise. Behaviour of the wrapped methods is unchanged. */
export interface DiagnosticsOptions { slowMs?: number; stallMs?: number; windowMs?: number; log?: (line: string) => void }

export function installSqlDiagnostics(options: DiagnosticsOptions = {}): () => void {
  const slowMs = options.slowMs ?? Number(process.env.CODEX_WEB_SLOW_SQL_MS ?? 250);
  const stallMs = options.stallMs ?? Number(process.env.CODEX_WEB_LOOP_STALL_MS ?? 500);
  const windowMs = options.windowMs ?? 10_000;
  const log = options.log ?? ((line: string) => console.warn(line));
  const lastReported = new Map<string, number>();
  const report = (kind: string, sql: string, ms: number) => {
    const key = `${kind}:${sql.slice(0, 60)}`, now = Date.now();
    // The same statement is reported at most every 5 s, so a hot loop cannot flood the log.
    if (now - (lastReported.get(key) ?? 0) < 5000) return;
    lastReported.set(key, now);
    if (lastReported.size > 200) lastReported.clear();
    log(JSON.stringify({ event: "slow-sql", op: kind, ms: Math.round(ms), sql: sql.replace(/\s+/g, " ").trim().slice(0, 200) }));
  };

  const restore: Array<() => void> = [];
  const wrap = <T extends object>(proto: T, name: string, sqlOf: (self: any, args: unknown[]) => string) => {
    const original = (proto as any)[name] as (...args: unknown[]) => unknown;
    if (typeof original !== "function") return;
    (proto as any)[name] = function (this: unknown, ...args: unknown[]) {
      const started = performance.now();
      try { return original.apply(this, args); }
      finally { const ms = performance.now() - started; if (ms >= slowMs) report(name, sqlOf(this, args), ms); }
    };
    restore.push(() => { (proto as any)[name] = original; });
  };
  wrap(StatementSync.prototype, "run", self => String(self.sourceSQL ?? ""));
  wrap(StatementSync.prototype, "get", self => String(self.sourceSQL ?? ""));
  wrap(StatementSync.prototype, "all", self => String(self.sourceSQL ?? ""));
  wrap(DatabaseSync.prototype, "exec", (_self, args) => String(args[0] ?? ""));

  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const timer = setInterval(() => {
    const maxMs = histogram.max / 1e6, p99 = histogram.percentile(99) / 1e6;
    histogram.reset();
    if (maxMs >= stallMs) log(JSON.stringify({ event: "event-loop-stall", maxMs: Math.round(maxMs), p99Ms: Math.round(p99), windowMs }));
  }, windowMs);
  timer.unref();

  return () => { clearInterval(timer); histogram.disable(); for (const undo of restore.reverse()) undo(); };
}
