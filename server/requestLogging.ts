/** Per-request access lines were the largest source of journal/syslog growth (one JSON line in, one out, for every poll).
 *  Only requests worth a look are logged: server errors, client errors that are not routine auth/404 noise, and slow responses. */
export const SLOW_REQUEST_MS = 3000;

export function shouldLogRequest(statusCode: number, elapsedMs: number): boolean {
  if (statusCode >= 500) return true;
  if (statusCode >= 400 && statusCode !== 401 && statusCode !== 404) return true;
  return elapsedMs > SLOW_REQUEST_MS;
}

/** Per-route aggregate (count, errors, total/max time, coarse histogram) so request volume and latency stay visible without per-request log lines.
 *  Keys use the route template (`GET /api/threads/:threadId`), so ids never create new keys. */
const ROUTE_BUCKETS_MS = [25, 50, 100, 200, 500, 1_000, 2_000, 3_000, 5_000, 10_000, 30_000, 60_000, Number.POSITIVE_INFINITY];
type RouteStat = { count: number; errors: number; totalMs: number; maxMs: number; buckets: number[] };
export interface RouteStatRow { route: string; n: number; err5xx: number; totalS: number; avgMs: number; p50LeMs: number; p95LeMs: number; maxMs: number }
const routeStats = new Map<string, RouteStat>();
let routeWindowStartedAt = Date.now();
/** Drained windows are kept (not only logged) so the admin diagnostics view can read 1 h / 24 h figures without resetting anything. */
const ROUTE_HISTORY_MS = 24 * 60 * 60_000;
const routeHistory: Array<{ startedAt: number; endedAt: number; stats: Map<string, RouteStat> }> = [];

const emptyStat = (): RouteStat => ({ count: 0, errors: 0, totalMs: 0, maxMs: 0, buckets: ROUTE_BUCKETS_MS.map(() => 0) });

export function recordRouteTiming(method: string, route: string | undefined, statusCode: number, elapsedMs: number): void {
  const key = `${method} ${route || "unmatched"}`;
  let stat = routeStats.get(key);
  if (!stat) {
    stat = emptyStat();
    routeStats.set(key, stat);
  }
  stat.count += 1;
  if (statusCode >= 500) stat.errors += 1;
  stat.totalMs += elapsedMs;
  if (elapsedMs > stat.maxMs) stat.maxMs = elapsedMs;
  stat.buckets[ROUTE_BUCKETS_MS.findIndex(limit => elapsedMs <= limit)] += 1;
}

function bucketUpperBound(stat: RouteStat, quantile: number): number {
  const target = stat.count * quantile;
  const max = Math.ceil(stat.maxMs);
  let seen = 0;
  for (let index = 0; index < stat.buckets.length; index += 1) {
    seen += stat.buckets[index];
    if (seen >= target) return Number.isFinite(ROUTE_BUCKETS_MS[index]) ? Math.min(ROUTE_BUCKETS_MS[index], max) : max;
  }
  return max;
}

function summarizeRoutes(stats: Map<string, RouteStat>): RouteStatRow[] {
  return [...stats.entries()].map(([route, stat]) => ({
    route,
    n: stat.count,
    err5xx: stat.errors,
    totalS: Math.round(stat.totalMs / 100) / 10,
    avgMs: stat.count ? Math.round(stat.totalMs / stat.count) : 0,
    p50LeMs: bucketUpperBound(stat, 0.5),
    p95LeMs: bucketUpperBound(stat, 0.95),
    maxMs: Math.round(stat.maxMs)
  })).sort((left, right) => right.totalS - left.totalS || right.n - left.n);
}

/** Returns the busiest routes by total time since the previous call and resets the counters.
 *  The drained window is archived for snapshotRouteStats (bounded to 24 h). */
export function drainRouteStats(limit = 40, now = Date.now()): Array<Record<string, number | string>> {
  const rows = summarizeRoutes(routeStats).map(({ avgMs: _avgMs, ...row }) => row);
  if (routeStats.size) routeHistory.push({ startedAt: routeWindowStartedAt, endedAt: now, stats: new Map(routeStats) });
  while (routeHistory.length && routeHistory[0].endedAt < now - ROUTE_HISTORY_MS) routeHistory.shift();
  routeStats.clear();
  routeWindowStartedAt = now;
  return rows.slice(0, limit);
}

/** Read-only view of roughly the last `windowMs` (current window plus archived windows that end inside it).
 *  Never resets counters. Granularity is the drain interval (15 min in production). */
export function snapshotRouteStats(windowMs: number, limit = 40, now = Date.now()): { since: number; rows: RouteStatRow[] } {
  const merged = new Map<string, RouteStat>();
  let since = routeWindowStartedAt;
  const add = (stats: Map<string, RouteStat>) => {
    for (const [route, stat] of stats) {
      const target = merged.get(route) ?? emptyStat();
      target.count += stat.count;
      target.errors += stat.errors;
      target.totalMs += stat.totalMs;
      target.maxMs = Math.max(target.maxMs, stat.maxMs);
      stat.buckets.forEach((value, index) => { target.buckets[index] += value; });
      merged.set(route, target);
    }
  };
  for (const window of routeHistory) {
    if (window.endedAt <= now - windowMs) continue;
    since = Math.min(since, window.startedAt);
    add(window.stats);
  }
  add(routeStats);
  return { since, rows: summarizeRoutes(merged).slice(0, limit) };
}

/** Test helper: forget all route statistics. */
export function resetRouteStatsForTest(now = Date.now()): void {
  routeStats.clear();
  routeHistory.length = 0;
  routeWindowStartedAt = now;
}
