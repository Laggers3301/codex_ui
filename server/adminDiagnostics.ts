/** Read-only admin diagnostics: one request returns event-loop stalls, per-route latency,
 *  grouped slow SQL, per-account upstream capacity/success counts, recent watchdog
 *  auto-interrupts, capacity fast retries with their outcome, and the size of the main
 *  database/log files.
 *  Only web administrators (the same set that manages web users) may read it. Nothing here
 *  writes, resets counters or blocks the event loop for long: route/SQL/stall figures come
 *  from in-memory buffers, upstream counts from an incremental chunked scan with a
 *  throttle, and file sizes from async stat calls behind a short cache. */
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticatedUserFromHeaders } from "./auth.js";
import { canCreateWebMember } from "../shared/memberManagement.js";
import { diagnostics as processRecorder, type DiagnosticsRecorder } from "./diagnosticsRecorder.js";
import { snapshotRouteStats } from "./requestLogging.js";
import { readPoolAccounts, UpstreamHealthScanner, type PoolAccount } from "./upstreamHealth.js";
import { capacityFailoverEnabled, capacityFastRetryEnabled } from "./capacityFastRetry.js";
import { CAPACITY_RETRY_LOG_NAME, readCapacityRetryLog, summarizeCapacityRetries, type CapacityRetryWindowSummary } from "./capacityRetryLog.js";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface FileSizeEntry { name: string; path: string; bytes: number; walBytes: number; modifiedAt: number | null }
export interface AccountFileSizes { accountId: string; logsBytes: number; logsWalBytes: number; otherSqliteBytes: number }
export interface FileSizeReport {
  sampledAt: number;
  disk: { path: string; totalBytes: number; freeBytes: number } | null;
  data: FileSizeEntry[];
  accounts: AccountFileSizes[];
}

async function sizeOf(file: string): Promise<{ bytes: number; modifiedAt: number | null } | null> {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() ? { bytes: stat.size, modifiedAt: stat.mtimeMs } : null;
  } catch { return null; }
}

/** Top-level *.sqlite files of the data directory (with their WAL), the auth diagnostics journal,
 *  and per account the codex log database and the remaining top-level sqlite files. */
export async function collectFileSizes(dataDir: string, accounts: PoolAccount[], now = Date.now()): Promise<FileSizeReport> {
  const data: FileSizeEntry[] = [];
  const names = await fs.readdir(dataDir).catch(() => [] as string[]);
  const candidates = [...names.filter(name => name.endsWith(".sqlite")), "auth-diagnostics/events.jsonl"];
  for (const name of candidates) {
    const file = path.join(dataDir, name);
    const main = await sizeOf(file);
    if (!main) continue;
    const wal = name.endsWith(".sqlite") ? await sizeOf(`${file}-wal`) : null;
    data.push({ name, path: file, bytes: main.bytes, walBytes: wal?.bytes ?? 0, modifiedAt: main.modifiedAt });
  }
  data.sort((left, right) => right.bytes + right.walBytes - left.bytes - left.walBytes);
  const accountSizes: AccountFileSizes[] = [];
  for (const account of accounts) {
    const entries = await fs.readdir(account.codexHome).catch(() => [] as string[]);
    let otherSqliteBytes = 0;
    for (const name of entries) {
      if (!/\.sqlite(?:-wal)?$/.test(name) || name.startsWith("logs_2.sqlite")) continue;
      otherSqliteBytes += (await sizeOf(path.join(account.codexHome, name)))?.bytes ?? 0;
    }
    const logs = await sizeOf(path.join(account.codexHome, "logs_2.sqlite"));
    const logsWal = await sizeOf(path.join(account.codexHome, "logs_2.sqlite-wal"));
    accountSizes.push({ accountId: account.id, logsBytes: logs?.bytes ?? 0, logsWalBytes: logsWal?.bytes ?? 0, otherSqliteBytes });
  }
  let disk: FileSizeReport["disk"] = null;
  try {
    const stat = await fs.statfs(dataDir);
    disk = { path: dataDir, totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize };
  } catch { /* unsupported or missing */ }
  return { sampledAt: now, disk, data, accounts: accountSizes };
}

export interface AdminDiagnosticsOptions {
  dataDir: string;
  poolFile?: string;
  recorder?: DiagnosticsRecorder;
  scanner?: UpstreamHealthScanner;
  isAdmin?: (userId: string) => boolean;
  now?: () => number;
  /** How long a request waits for the upstream scan before answering with what it has. */
  scanWaitMs?: number;
  fileCacheMs?: number;
}

const ratio = (capacity: number, success: number): number | null => capacity + success > 0 ? Math.round(capacity / (capacity + success) * 1000) / 1000 : null;

export function registerAdminDiagnosticsRoutes(app: FastifyInstance, options: AdminDiagnosticsOptions): void {
  const recorder = options.recorder ?? processRecorder;
  const now = options.now ?? Date.now;
  const isAdmin = options.isAdmin ?? canCreateWebMember;
  const scanner = options.scanner ?? new UpstreamHealthScanner({ poolFile: options.poolFile, now });
  const scanWaitMs = options.scanWaitMs ?? 3_000;
  const fileCacheMs = options.fileCacheMs ?? 60_000;
  let files: { at: number; report: Promise<FileSizeReport> } | null = null;
  // Same-account vs switched fast retries from the durable log (capacityRetryLog.ts), re-read at most once a minute.
  let retryLog: { at: number; last24h: CapacityRetryWindowSummary; last7d: CapacityRetryWindowSummary } | null = null;
  const retryLogSummary = (at: number) => {
    if (!retryLog || at - retryLog.at > fileCacheMs) {
      const records = readCapacityRetryLog(path.join(options.dataDir, CAPACITY_RETRY_LOG_NAME), at - 7 * DAY_MS);
      retryLog = { at, last24h: summarizeCapacityRetries(records, at - DAY_MS), last7d: summarizeCapacityRetries(records, at - 7 * DAY_MS) };
    }
    return { last24h: retryLog.last24h, last7d: retryLog.last7d };
  };
  app.addHook("onClose", async () => { scanner.close(); });

  const admin = (request: FastifyRequest, reply: FastifyReply): string | null => {
    const user = authenticatedUserFromHeaders(request.headers);
    if (!user || user === "auth-disabled") { reply.code(401).send({ error: "请先登录。" }); return null; }
    if (!isAdmin(user)) { reply.code(403).send({ error: "仅管理员可以查看系统诊断。" }); return null; }
    return user;
  };

  app.get("/api/admin/diagnostics", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!admin(request, reply)) return;
    const accounts = readPoolAccounts(options.poolFile);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      scanner.refresh().catch(() => undefined),
      new Promise<void>(resolve => { timer = setTimeout(resolve, scanWaitMs); timer.unref?.(); })
    ]);
    clearTimeout(timer);
    const at = now();
    if (!files || at - files.at > fileCacheMs) files = { at, report: collectFileSizes(options.dataDir, accounts, at) };
    const fileReport = await files.report;
    const upstream = scanner.snapshot();
    const memory = process.memoryUsage();
    return {
      data: {
        generatedAt: at,
        process: {
          pid: process.pid,
          startedAt: recorder.startedAt,
          uptimeS: Math.round(process.uptime()),
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          nodeVersion: process.version
        },
        thresholds: {
          loopStallMs: Number(process.env.CODEX_WEB_LOOP_STALL_MS ?? 500),
          slowSqlMs: Number(process.env.CODEX_WEB_SLOW_SQL_MS ?? 250)
        },
        eventLoop: {
          last1h: recorder.stallSummary(HOUR_MS, at),
          last24h: recorder.stallSummary(DAY_MS, at),
          recent: recorder.recentStalls(10)
        },
        routes: {
          last1h: snapshotRouteStats(HOUR_MS, 30, at),
          last24h: snapshotRouteStats(DAY_MS, 30, at)
        },
        slowSql: {
          last1h: recorder.slowSqlGroups(HOUR_MS, 20, at),
          last24h: recorder.slowSqlGroups(DAY_MS, 20, at)
        },
        upstream: {
          refreshedAt: upstream.refreshedAt,
          scanning: upstream.scanning,
          accounts: upstream.accounts.map(account => ({
            ...account,
            capacityRatio15m: ratio(account.last15m.capacity, account.last15m.success),
            capacityRatio24h: ratio(account.last24h.capacity, account.last24h.success)
          })),
          recentRetries: recorder.recentUpstreamRetries(30)
        },
        autoInterrupts: {
          last24hCount: recorder.autoInterruptCount(DAY_MS, at),
          recent: recorder.recentAutoInterrupts(30)
        },
        turnFailures: recorder.recentTurnFailures(30),
        fastRetries: {
          enabled: capacityFastRetryEnabled(),
          last1h: recorder.fastRetrySummary(HOUR_MS, at),
          last24h: recorder.fastRetrySummary(DAY_MS, at),
          recent: recorder.recentFastRetries(30),
          failoverEnabled: capacityFailoverEnabled(),
          byAccountSwitch: retryLogSummary(at)
        },
        files: fileReport
      }
    };
  });
}
