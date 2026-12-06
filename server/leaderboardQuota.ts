// Token leaderboard and tracked-quota accounting (moved verbatim from routes.ts).
import { isCodexPlusQuota } from "../shared/codexAllowance.js";
import { getClaudeService } from "./claudeService.js";
import fs from "node:fs";
import { ProviderUsageTracker } from "./providerUsage.js";
import { type ClaudeBillingEntry, cachedClaudeBilling, readClaudeBilling } from "./claudeBilling.js";
import path from "node:path";
import type { CodexBridge } from "./codexBridge.js";
import { isAccountPoolBridge } from "./accountPoolBridge.js";
import { readableRolloutPath } from "./rolloutStorage.js";
import { inheritedBillingTurnIds } from "./leaderboardForkUsage.js";
import { billingLines } from "./billingLines.js";
import { deletedWebUserIds, webUserDisplayNames, isDeletedWebUser } from "./auth.js";
import { AppError } from "./appErrors.js";
import { memberRealName } from "../shared/memberDirectory.js";
import { serverConfig } from "./config.js";
import type { ProjectStore } from "./db.js";
import { findThreadJsonlPathById } from "./threadFallback.js";
import { type TrackedQuotaLedgerAccount, advanceTrackedQuotaLedger } from "./trackedQuotaLedger.js";
import { type PublicCodexQuota, safeCount, sanitizeCodexQuota, readCachedCodexQuota } from "./codexStatusSanitize.js";
import { userWorkspaceRoot, asRecord, stringOrNull } from "./routeUtils.js";

type PublicTokenBreakdown = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

type PublicLeaderboardModelUsage = PublicTokenBreakdown & {
  model: string;
  effort: string | null;
  sessionCount: number;
  quotaPercent?: number | null;
  poolQuotaPercent?: number | null;
};

type PublicLeaderboardUserUsage = PublicTokenBreakdown & {
  userId: string;
  displayName?: string | null;
  poolQuotaPercent?: number | null;
  sharePercent: number;
  quotaPercent: number | null;
  sessionCount: number;
  models: PublicLeaderboardModelUsage[];
};

type PublicLeaderboardScope = {
  totalTokens: number;
  resetAt: number | null;
  resetWindowMins: number | null;
  startAt: number | null;
  quotaUsedPercent: number | null;
  users: PublicLeaderboardUserUsage[];
};

type PublicCodexLeaderboard = {
  currentCycle: PublicLeaderboardScope;
  lifetime: PublicLeaderboardScope;
  updatedAt: string;
  errors: string[];
  quotaAccountCount?: number;
};

/** Filter at response time, including cached boards, preserving actual billing totals. */
export function filterDeletedLeaderboardUsers(
  board: PublicCodexLeaderboard,
  deletedIds: ReadonlySet<string> = deletedWebUserIds()
): PublicCodexLeaderboard {
  if (!deletedIds.size) return board;
  return {
    ...board,
    currentCycle: { ...board.currentCycle, users: board.currentCycle.users.filter(user => !deletedIds.has(user.userId)) },
    lifetime: { ...board.lifetime, users: board.lifetime.users.filter(user => !deletedIds.has(user.userId)) }
  };
}

export function presentLeaderboard(board: PublicCodexLeaderboard): PublicCodexLeaderboard {
  const filtered = filterDeletedLeaderboardUsers(board);
  const displayNames = webUserDisplayNames();
  const count = board.quotaAccountCount ?? 0;
  const poolPercent = (quota: number | null | undefined): number | null =>
    count > 0 && typeof quota === "number" && Number.isFinite(quota) ? round2(quota / count) : null;
  const scope = (value: PublicLeaderboardScope): PublicLeaderboardScope => ({
    ...value,
    users: value.users.map(user => ({
      ...user,
      displayName: displayNames.get(user.userId) ?? memberRealName(user.userId),
      poolQuotaPercent: poolPercent(user.quotaPercent),
      models: user.models.map(model => ({ ...model, poolQuotaPercent: poolPercent(model.quotaPercent) }))
    })).sort((a, b) => (b.poolQuotaPercent ?? -1) - (a.poolQuotaPercent ?? -1)
      || b.totalTokens - a.totalTokens || a.userId.localeCompare(b.userId))
  });
  return { ...filtered, currentCycle: scope(filtered.currentCycle), lifetime: scope(filtered.lifetime) };
}

type TokenAccumulator = PublicTokenBreakdown;

type AggregateBucket = {
  sessions: Set<string>;
  models: Map<string, { model: string; effort: string | null; sessions: Set<string>; totals: TokenAccumulator }>;
  totals: TokenAccumulator;
};

type LeaderboardFileUsage = TokenAccumulator & {
  userId: string;
  sessionId: string;
  model: string;
  effort: string | null;
  resetAt: number | null;
  occurredAt?: number | null;
  dayKey?: string | null;
};

type LeaderboardFileSummary = {
  size: number;
  mtimeMs: number;
  startAt: number | null;
  usage: LeaderboardFileUsage[];
  granularity?: "day" | "event";
  billingVersion?: number;
  providerUsageVersion?: number;
};

type LeaderboardFileCachePayload = {
  version: 1;
  files: Record<string, LeaderboardFileSummary>;
};

type LeaderboardAccountSource = {
  id: string;
  label: string;
  kind: "codex-account" | "api-provider";
  sessionsRoot: string;
  quota: PublicCodexQuota;
};

export function contributesLeaderboardQuota(source?: LeaderboardAccountSource): boolean {
  return source?.kind !== "api-provider" && !isCodexPlusQuota(source?.quota);
}

type LeaderboardCycleWindow = {
  startAt: number;
  resetAt: number | null;
  resetWindowMins: number | null;
};

// Quota snapshots from parallel Codex processes can differ by seconds (and
// occasionally a few minutes) while still referring to the same weekly cycle.
// Do not use the JSONL timestamp alone for GPT: imported rollouts may stamp
// old usage with the import time, making historical tokens look current.
const leaderboardResetDriftSeconds = 5 * 60;

export type PublicTrackedQuotaDayAccount = {
  accountId: string;
  accountLabel: string;
  userTokens: number;
  quotaPercent: number;
};

export type PublicTrackedQuotaDay = {
  date: string;
  userTokens: number;
  quotaPercent: number;
  accounts: PublicTrackedQuotaDayAccount[];
};

export type PublicTrackedQuotaAccount = {
  independentTokens?: boolean;
  accountId: string;
  accountLabel: string;
  cycleStartAt: number | null;
  resetAt: number | null;
  accountUsedPercent: number | null;
  accountRemainingPercent: number | null;
  userCycleTokens: number;
  userCycleQuotaPercent: number;
  todayTokens: number;
  todayQuotaPercent: number;
};

export type PublicTrackedQuotaUsage = {
  userId: string;
  timeZone: string;
  today: string;
  dailyLimitPercent: number;
  dailyLimitEnforced?: boolean;
  unlimitedAccountId: string | null;
  todayQuotaPercent: number;
  blocked: boolean;
  accounts: PublicTrackedQuotaAccount[];
  days: PublicTrackedQuotaDay[];
  updatedAt: string;
  errors: string[];
};

const leaderboardCacheTtlMs = 60_000;
const leaderboardFileCachePath = path.join(serverConfig.dataDir, "leaderboard-file-cache.json");
export let leaderboardCache: { data: PublicCodexLeaderboard; expiresAt: number; resetKey: string } | null = null;
let leaderboardRefreshInFlight: Promise<PublicCodexLeaderboard> | null = null;
let leaderboardFileCacheLoaded = false;
const leaderboardFileCache = new Map<string, LeaderboardFileSummary>();
// Large active rollouts (hundreds of MB with screenshots) were fully re-parsed on
// every append; between full scans their slightly stale summary is good enough.
const leaderboardScanAt = new Map<string, number>();
const LEADERBOARD_LARGE_FILE_BYTES = 64 * 1024 * 1024;
const LEADERBOARD_LARGE_RESCAN_MS = Number(process.env.CODEX_WEB_LEADERBOARD_LARGE_RESCAN_MS) || 20 * 60_000;
type LeaderboardIncrementalCursor = {
  offset: number;
  preciseTimestamps: boolean;
  sessionId: string;
  userId: string | null;
  model: string;
  effort: string | null;
  startAt: number | null;
  tokenEventIndex: number;
  currentTurnId: string | null;
  inheritedTurns: Set<string>;
  trackerPrevious: ReturnType<ProviderUsageTracker["snapshot"]>;
  usageByKey: Map<string, LeaderboardFileUsage>;
};
const leaderboardIncrementalCursors = new Map<string, LeaderboardIncrementalCursor>();
let trackedQuotaCache: { data: PublicTrackedQuotaUsage; expiresAt: number } | null = null;
let trackedQuotaRefreshInFlight: Promise<PublicTrackedQuotaUsage> | null = null;
let trackedQuotaDiskCacheLoaded = false;
const trackedQuotaCacheTtlMs = 60_000;
const trackedQuotaCachePath = path.join(serverConfig.dataDir, "tracked-quota-cache.json");
const trackedQuotaLedgerPath = path.join(serverConfig.dataDir, "tracked-quota-ledger.json");

function readTrackedQuotaLedger(): Record<string, TrackedQuotaLedgerAccount> {
  try {
    const payload = JSON.parse(fs.readFileSync(trackedQuotaLedgerPath, "utf8")) as {
      version?: number;
      userId?: string;
      accounts?: Record<string, TrackedQuotaLedgerAccount>;
    };
    if (payload.version !== 1 || payload.userId !== serverConfig.trackedQuotaUser || !payload.accounts) return {};
    return payload.accounts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Unable to read tracked quota ledger: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {};
  }
}

function persistTrackedQuotaLedger(accounts: Record<string, TrackedQuotaLedgerAccount>): void {
  fs.mkdirSync(path.dirname(trackedQuotaLedgerPath), { recursive: true, mode: 0o700 });
  const temporary = `${trackedQuotaLedgerPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, userId: serverConfig.trackedQuotaUser, accounts }), { mode: 0o600 });
  fs.renameSync(temporary, trackedQuotaLedgerPath);
}

function emptyTokenAccumulator(): TokenAccumulator {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
}

function addTokenAccumulator(target: TokenAccumulator, next: Partial<TokenAccumulator>): void {
  target.inputTokens += next.inputTokens ?? 0;
  target.cachedInputTokens += next.cachedInputTokens ?? 0;
  target.cacheWriteInputTokens += next.cacheWriteInputTokens ?? 0;
  target.outputTokens += next.outputTokens ?? 0;
  target.reasoningOutputTokens += next.reasoningOutputTokens ?? 0;
  target.totalTokens += next.totalTokens ?? 0;
}

function round2(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) {
    return null;
  }
  return Math.round(value * 100) / 100;
}

function naturalDayKey(timestampSeconds: number, timeZone = serverConfig.trackedQuotaTimeZone): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(timestampSeconds * 1000));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function estimatedQuotaPercent(userTokens: number, totalTokens: number, accountUsedPercent: number | null): number {
  if (userTokens <= 0 || totalTokens <= 0 || accountUsedPercent === null || !Number.isFinite(accountUsedPercent)) return 0;
  return round2((userTokens / totalTokens) * accountUsedPercent) ?? 0;
}

function loadTrackedQuotaDiskCache(): void {
  if (trackedQuotaDiskCacheLoaded) return;
  trackedQuotaDiskCacheLoaded = true;
  try {
    const data = JSON.parse(fs.readFileSync(trackedQuotaCachePath, "utf8")) as PublicTrackedQuotaUsage;
    const today = naturalDayKey(Math.floor(Date.now() / 1000));
    if (
      data?.today === today
      && data.userId === serverConfig.trackedQuotaUser
      && data.timeZone === serverConfig.trackedQuotaTimeZone
      && data.dailyLimitPercent === serverConfig.trackedQuotaDailyLimitPercent
      && data.unlimitedAccountId === (serverConfig.trackedQuotaAllowedAccountId || null)
      && Array.isArray(data.accounts)
      && Array.isArray(data.days)
    ) {
      // Return the last complete snapshot immediately after a process restart,
      // then refresh it in the background on the first request.
      trackedQuotaCache = { data: withCurrentTrackedQuotaPolicy(data), expiresAt: 0 };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Unable to read tracked quota cache: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function persistTrackedQuotaDiskCache(data: PublicTrackedQuotaUsage): void {
  fs.mkdirSync(path.dirname(trackedQuotaCachePath), { recursive: true, mode: 0o700 });
  const temporary = `${trackedQuotaCachePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(temporary, trackedQuotaCachePath);
}

function loadLeaderboardFileCache(): void {
  if (leaderboardFileCacheLoaded) return;
  leaderboardFileCacheLoaded = true;
  try {
    const payload = JSON.parse(fs.readFileSync(leaderboardFileCachePath, "utf8")) as LeaderboardFileCachePayload;
    if (payload.version !== 1 || !payload.files || typeof payload.files !== "object") return;
    for (const [filePath, summary] of Object.entries(payload.files)) {
      if (summary && Number.isFinite(summary.size) && Number.isFinite(summary.mtimeMs) && Array.isArray(summary.usage)) {
        leaderboardFileCache.set(filePath, summary);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Unable to read leaderboard cache: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// The cache is ~50 MB of JSON; stringifying and rewriting it synchronously on every scan that
// touched any file blocked the event loop for 250+ ms each time. Persist at most once per
// interval (leading edge immediately, later changes coalesced into one trailing write, plus a
// final write at process exit). Losing the last few seconds only means those few changed
// files are summarised again after a restart - the cache is keyed by size+mtime.
// Measured 2026-12-05: 50.4 MB / 3763 files; JSON.stringify 118 ms + 50 MB writeFileSync on the
// main thread per persist. The cache is keyed by size+mtime, so a longer interval only means a few
// more files re-summarised after a crash; process exit still flushes.
const leaderboardPersistIntervalMs = Number(process.env.CODEX_WEB_LEADERBOARD_PERSIST_MS) || 10 * 60_000;
let leaderboardPersistTimer: NodeJS.Timeout | null = null, leaderboardLastPersistAt = 0, leaderboardPersistDirty = false;
function flushLeaderboardFileCache(): void {
  if (leaderboardPersistTimer) { clearTimeout(leaderboardPersistTimer); leaderboardPersistTimer = null; }
  if (!leaderboardPersistDirty) return;
  leaderboardPersistDirty = false; leaderboardLastPersistAt = Date.now();
  try { persistLeaderboardFileCache(); }
  catch (error) { leaderboardPersistDirty = true; console.warn(`Unable to persist leaderboard cache: ${error instanceof Error ? error.message : String(error)}`); }
}
process.once("exit", flushLeaderboardFileCache);
function schedulePersistLeaderboardFileCache(): void {
  leaderboardPersistDirty = true;
  if (leaderboardPersistTimer) return;
  const wait = leaderboardLastPersistAt + leaderboardPersistIntervalMs - Date.now();
  if (wait <= 0) { flushLeaderboardFileCache(); return; }
  leaderboardPersistTimer = setTimeout(flushLeaderboardFileCache, wait);
  leaderboardPersistTimer.unref?.();
}

function persistLeaderboardFileCache(): void {
  fs.mkdirSync(path.dirname(leaderboardFileCachePath), { recursive: true, mode: 0o700 });
  const temporary = `${leaderboardFileCachePath}.${process.pid}.tmp`;
  const payload: LeaderboardFileCachePayload = {
    version: 1,
    files: Object.fromEntries(leaderboardFileCache)
  };
  fs.writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(temporary, leaderboardFileCachePath);
}

function walkJsonlFiles(root: string): string[] {
  if (!root || !fs.existsSync(root)) {
    return [];
  }
  const pending = [root];
  const result: string[] = [];
  const seen = new Set<string>(); // a .jsonl and its .jsonl.zst twin count once; O(1), not O(n) per file
  while (pending.length) {
    const current = pending.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const nextPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(nextPath);
      } else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) {
        const canonical=nextPath.replace(/\.zst$/,'');
        if(!seen.has(canonical)){seen.add(canonical);result.push(canonical);}
      }
    }
  }
  return result;
}

export function userIdFromSessionCwd(cwd: string | null, isKnownUser?: (userId: string) => boolean): string | null {
  if (!cwd) {
    return null;
  }
  const normalizedRoot = path.resolve(userWorkspaceRoot);
  const normalizedCwd = path.resolve(cwd);
  if (normalizedCwd.startsWith(`${normalizedRoot}${path.sep}`)) {
    const [firstSegment] = path.relative(normalizedRoot, normalizedCwd).split(path.sep);
    return firstSegment?.trim() || null;
  }
  // Some existing users run Codex directly in /home/example-user/<login> rather than
  // the managed users root. Only trust this layout for a registered login.
  const homeRoot = path.dirname(path.dirname(normalizedRoot));
  if (isKnownUser && normalizedCwd.startsWith(`${homeRoot}${path.sep}`)) {
    const [firstSegment] = path.relative(homeRoot, normalizedCwd).split(path.sep);
    if (firstSegment && isKnownUser(firstSegment)) return firstSegment;
  }
  return null;
}

function sessionMetadataFromFileStart(filePath: string): Record<string, unknown> | null {
  const buffer = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, bytes).split("\n", 1)[0];
    const record = JSON.parse(firstLine) as { type?: string; payload?: Record<string, unknown> };
    return record.type === "session_meta" ? record.payload ?? null : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function sessionCwdFromFileStart(filePath: string): string | null {
  return stringOrNull(sessionMetadataFromFileStart(filePath)?.cwd);
}

function aggregateBucketFor(map: Map<string, AggregateBucket>, userId: string): AggregateBucket {
  let bucket = map.get(userId);
  if (!bucket) {
    bucket = {
      sessions: new Set<string>(),
      models: new Map(),
      totals: emptyTokenAccumulator()
    };
    map.set(userId, bucket);
  }
  return bucket;
}

function recordUsage(
  bucketMap: Map<string, AggregateBucket>,
  userId: string,
  sessionId: string,
  model: string,
  effort: string | null,
  usage: TokenAccumulator
): void {
  if (!usage.totalTokens) {
    return;
  }
  const bucket = aggregateBucketFor(bucketMap, userId);
  bucket.sessions.add(sessionId);
  addTokenAccumulator(bucket.totals, usage);
  const modelKey = `${model}::${effort ?? ""}`;
  let modelBucket = bucket.models.get(modelKey);
  if (!modelBucket) {
    modelBucket = {
      model,
      effort,
      sessions: new Set<string>(),
      totals: emptyTokenAccumulator()
    };
    bucket.models.set(modelKey, modelBucket);
  }
  modelBucket.sessions.add(sessionId);
  addTokenAccumulator(modelBucket.totals, usage);
}

function finalizeLeaderboardScope(
  source: Map<string, AggregateBucket>,
  options: { totalQuotaUsedPercent: number | null; resetAt: number | null; resetWindowMins: number | null; startAt?: number | null }
): PublicLeaderboardScope {
  const totalTokens = Array.from(source.values()).reduce((sum, entry) => sum + entry.totals.totalTokens, 0);
  const users = Array.from(source.entries())
    .map(([userId, bucket]) => {
      const sharePercent = totalTokens > 0 ? round2((bucket.totals.totalTokens / totalTokens) * 100) ?? 0 : 0;
      const quotaPercent = totalTokens > 0 && options.totalQuotaUsedPercent !== null
        ? round2((bucket.totals.totalTokens / totalTokens) * options.totalQuotaUsedPercent)
        : null;
      const models = Array.from(bucket.models.values())
        .map((modelBucket) => ({
          model: modelBucket.model,
          effort: modelBucket.effort,
          sessionCount: modelBucket.sessions.size,
          quotaPercent: totalTokens > 0 && options.totalQuotaUsedPercent !== null
            ? round2((modelBucket.totals.totalTokens / totalTokens) * options.totalQuotaUsedPercent)
            : null,
          ...modelBucket.totals
        }))
        .sort((left, right) => right.totalTokens - left.totalTokens || left.model.localeCompare(right.model));
      return {
        userId,
        sharePercent,
        quotaPercent,
        sessionCount: bucket.sessions.size,
        ...bucket.totals,
        models
      };
    })
    .sort((left, right) => right.totalTokens - left.totalTokens || left.userId.localeCompare(right.userId));
  return {
    totalTokens,
    resetAt: options.resetAt,
    resetWindowMins: options.resetWindowMins,
    startAt: options.startAt !== undefined
      ? options.startAt
      : options.resetAt !== null && options.resetWindowMins !== null && options.resetWindowMins > 0
        ? options.resetAt - options.resetWindowMins * 60
        : null,
    quotaUsedPercent: options.totalQuotaUsedPercent,
    users
  };
}

export function claudeTokenLeaderboard(entries:ClaudeBillingEntry[],window:LeaderboardCycleWindow):PublicCodexLeaderboard{
  const lifetime=new Map<string,AggregateBucket>(),cycle=new Map<string,AggregateBucket>();let first:number|null=null;
  for(const entry of entries){
    const at=Math.floor(entry.at/1000);first=first===null?at:Math.min(first,at);
    recordUsage(lifetime,entry.userId,entry.threadId,entry.model,entry.effort,entry);
    if(at>=window.startAt&&(window.resetAt===null||at<window.resetAt))recordUsage(cycle,entry.userId,entry.threadId,entry.model,entry.effort,entry);
  }
  return{currentCycle:finalizeLeaderboardScope(cycle,{totalQuotaUsedPercent:null,...window}),
    lifetime:finalizeLeaderboardScope(lifetime,{totalQuotaUsedPercent:null,startAt:first,resetAt:null,resetWindowMins:null}),updatedAt:new Date().toISOString(),errors:[]};
}
export function mergeClaudeTokens(boards:PublicCodexLeaderboard[],sources:LeaderboardAccountSource[],entries:ClaudeBillingEntry[],window:LeaderboardCycleWindow){
  if(!entries.length)return mergeAccountLeaderboards(boards,sources);
  return mergeAccountLeaderboards([...boards,claudeTokenLeaderboard(entries,window)],[...sources,
    {id:'reclaude',label:'ReClaude',kind:'api-provider',sessionsRoot:'',quota:{} as PublicCodexQuota}]);
}

function sharedNumericValue(values: Array<number | null>): number | null {
  const normalized = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (!normalized.length) {
    return null;
  }
  const first = normalized[0];
  return normalized.every((value) => value === first) ? first : null;
}

function numericBoundary(values: Array<number | null>, direction: "min" | "max"): number | null {
  const normalized = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (!normalized.length) {
    return null;
  }
  return direction === "min" ? Math.min(...normalized) : Math.max(...normalized);
}

function mergeLeaderboardScopes(
  scopes: PublicLeaderboardScope[],
  accountLabels: string[],
  separateAccounts = true,
  combinedQuotaUsedPercent: number | null = null
): PublicLeaderboardScope {
  const buckets = new Map<string, AggregateBucket>();
  for (const [scopeIndex, scope] of scopes.entries()) {
    const accountLabel = accountLabels[scopeIndex] || `账号 ${scopeIndex + 1}`;
    for (const user of scope.users) {
      // The same Web login can use both purchased Codex accounts.  Keep those
      // rows separate instead of silently folding account two into account one.
      const displayUserId = separateAccounts ? `${user.userId} · ${accountLabel}` : user.userId;
      const bucket = aggregateBucketFor(buckets, displayUserId);
      // A peer can only observe a count, not individual session IDs.  Use
      // synthetic IDs so the displayed count remains additive across hosts.
      for (let index = 0; index < user.sessionCount; index += 1) {
        bucket.sessions.add(`${displayUserId}:${scopeIndex}:${index}`);
      }
      addTokenAccumulator(bucket.totals, user);
      for (const model of user.models) {
        const key = `${model.model}::${model.effort ?? ""}`;
        let modelBucket = bucket.models.get(key);
        if (!modelBucket) {
          modelBucket = { model: model.model, effort: model.effort, sessions: new Set<string>(), totals: emptyTokenAccumulator() };
          bucket.models.set(key, modelBucket);
        }
        for (let index = 0; index < model.sessionCount; index += 1) {
          modelBucket.sessions.add(`${displayUserId}:${scopeIndex}:${key}:${index}`);
        }
        addTokenAccumulator(modelBucket.totals, model);
      }
    }
  }
  // Separate Codex accounts have separate rate-limit windows, so a merged
  // board deliberately has no misleading single quota percentage/reset time.
  return finalizeLeaderboardScope(
    buckets,
    {
      totalQuotaUsedPercent: combinedQuotaUsedPercent,
      resetAt: numericBoundary(scopes.map((scope) => scope.resetAt), "max"),
      resetWindowMins: sharedNumericValue(scopes.map((scope) => scope.resetWindowMins)),
      startAt: numericBoundary(scopes.map((scope) => scope.startAt), "min")
    }
  );
}

/** API plans have no Codex quota reset; rank them over the same visible GPT window. */
export function apiLeaderboardCycleWindow(
  cycles: Array<{ resetAt: number | null; resetWindowMins: number | null }>,
  nowSeconds: number
): LeaderboardCycleWindow {
  const valid = cycles.flatMap(({ resetAt, resetWindowMins }) =>
    resetAt !== null && resetWindowMins !== null && resetWindowMins > 0
      ? [{ startAt: resetAt - resetWindowMins * 60, resetAt }]
      : []
  );
  return valid.length
    ? {
        startAt: Math.min(...valid.map((cycle) => cycle.startAt)),
        resetAt: Math.max(...valid.map((cycle) => cycle.resetAt)),
        resetWindowMins: null
      }
    : { startAt: nowSeconds - 7 * 24 * 60 * 60, resetAt: null, resetWindowMins: null };
}

export function usageInLeaderboardCycle(
  usage: { resetAt: number | null; occurredAt?: number | null },
  sourceKind: LeaderboardAccountSource["kind"],
  window: LeaderboardCycleWindow
): boolean {
  if (sourceKind !== "api-provider") {
    return window.resetAt !== null && usage.resetAt !== null
      && Math.abs(usage.resetAt - window.resetAt) <= leaderboardResetDriftSeconds;
  }
  return usage.occurredAt !== null && usage.occurredAt !== undefined
    && usage.occurredAt >= window.startAt
    && (window.resetAt === null || usage.occurredAt < window.resetAt);
}

/** Express historical tokens as equivalent current-cycle quota, not token share.
 * Historical model prices/limits were not recorded, so this is an estimate. */
export function estimateLifetimeTokenQuota(historicalTokens: number, cycleTokens: number, cycleQuotaPercent: number | null): number | null {
  if (!Number.isFinite(historicalTokens) || historicalTokens < 0 || !Number.isFinite(cycleTokens) || cycleTokens <= 0
    || typeof cycleQuotaPercent !== "number" || !Number.isFinite(cycleQuotaPercent) || cycleQuotaPercent <= 0) return null;
  return round2(historicalTokens / cycleTokens * cycleQuotaPercent);
}

export function mergeAccountLeaderboards(boards: PublicCodexLeaderboard[], sources: LeaderboardAccountSource[]): PublicCodexLeaderboard {
  const codexBoards = boards.filter((_, index) => contributesLeaderboardQuota(sources[index]));
  const calibrated = codexBoards.filter(board => estimateLifetimeTokenQuota(1, board.currentCycle.totalTokens, board.currentCycle.quotaUsedPercent) !== null);
  const poolCycleTokens = calibrated.reduce((sum, board) => sum + board.currentCycle.totalTokens, 0);
  const poolCycleQuota = calibrated.reduce((sum, board) => sum + (board.currentCycle.quotaUsedPercent ?? 0), 0);
  const lifetimeScopes = codexBoards.map(board => {
    const ownCalibration = estimateLifetimeTokenQuota(1, board.currentCycle.totalTokens, board.currentCycle.quotaUsedPercent) !== null;
    const estimate = (tokens: number) => estimateLifetimeTokenQuota(tokens,
      ownCalibration ? board.currentCycle.totalTokens : poolCycleTokens,
      ownCalibration ? board.currentCycle.quotaUsedPercent : poolCycleQuota);
    return { ...board.lifetime, quotaUsedPercent: estimate(board.lifetime.totalTokens),
      users: board.lifetime.users.map(user => ({ ...user, quotaPercent: estimate(user.totalTokens),
        models: user.models.map(model => ({ ...model, quotaPercent: estimate(model.totalTokens) })) })) };
  });

  const mergePeriod = (period: "currentCycle" | "lifetime"): PublicLeaderboardScope => {
    const quotaScopes = period === "currentCycle" ? codexBoards.map(board => board.currentCycle) : lifetimeScopes;
    const quotaByUser = new Map<string, number>();
    const quotaByModel = new Map<string, Map<string, number>>();
    const unknownUsers = new Set<string>(), unknownModels = new Map<string, Set<string>>();
    for (const scope of quotaScopes) {
      for (const user of scope.users) {
        if (user.quotaPercent !== null) quotaByUser.set(user.userId, (quotaByUser.get(user.userId) ?? 0) + user.quotaPercent);
        else if (period === "lifetime") unknownUsers.add(user.userId);
        const models = quotaByModel.get(user.userId) ?? new Map<string, number>();
        const missing = unknownModels.get(user.userId) ?? new Set<string>();
        for (const model of user.models) {
          const quota = model.quotaPercent ?? (user.quotaPercent !== null && user.totalTokens > 0
            ? user.quotaPercent * model.totalTokens / user.totalTokens : null);
          const key = `${model.model}::${model.effort ?? ""}`;
          if (quota !== null) models.set(key, (models.get(key) ?? 0) + quota);
          else if (period === "lifetime") missing.add(key);
        }
        quotaByModel.set(user.userId, models);
        unknownModels.set(user.userId, missing);
      }
    }
    const merged = mergeLeaderboardScopes(boards.map(board => board[period]), boards.map((_, index) => `账号 ${index + 1}`), false,
      quotaScopes.some(scope => scope.quotaUsedPercent !== null)
        ? quotaScopes.reduce((sum, scope) => sum + (scope.quotaUsedPercent ?? 0), 0) : null);
    // Independent API and Plus tokens remain visible without consuming this pool's quota.
    merged.users = merged.users.map(user => ({ ...user,
      quotaPercent: unknownUsers.has(user.userId) ? null : quotaByUser.get(user.userId) ?? null,
      models: user.models.map(model => ({ ...model, quotaPercent:
        unknownModels.get(user.userId)?.has(`${model.model}::${model.effort ?? ""}`) ? null
          : quotaByModel.get(user.userId)?.get(`${model.model}::${model.effort ?? ""}`) ?? null })) }));
    return merged;
  };
  return { quotaAccountCount: codexBoards.length, currentCycle: mergePeriod("currentCycle"), lifetime: mergePeriod("lifetime"),
    updatedAt: new Date().toISOString(), errors: boards.flatMap(board => board.errors) };
}

/** The leaderboard and quota panel must show the same accrued estimate;
 * dividing again by other users' tokens would dilute previously assigned use. */
export function applyAccruedTrackedQuota(
  board: PublicCodexLeaderboard,
  sources: LeaderboardAccountSource[],
  ledger: Record<string, TrackedQuotaLedgerAccount>,
  userId: string
): PublicCodexLeaderboard {
  const matched = sources.filter(source => contributesLeaderboardQuota(source) && ledger[source.id]
    && source.quota.rateLimits?.primary?.resetsAt != null
    && Math.abs(ledger[source.id].resetAt - source.quota.rateLimits.primary.resetsAt) <= leaderboardResetDriftSeconds);
  if (!matched.length) return board;
  const accrued = round2(matched.reduce((sum, source) => sum + ledger[source.id].userCycleQuotaPercent, 0));
  if (accrued === null) return board;
  return { ...board, currentCycle: { ...board.currentCycle, users: board.currentCycle.users.map(user => {
    if (!sameTrackedUser(user.userId, userId)) return user;
    const models = user.models ?? [];
    const total = models.reduce((sum, model) => sum + (model.quotaPercent ?? 0), 0);
    return { ...user, quotaPercent: accrued, models: models.map(model => ({ ...model,
      quotaPercent: model.quotaPercent != null && total > 0 ? round2(accrued * model.quotaPercent / total) : null })) };
  }) } };
}

async function mergePeerLeaderboards(local: PublicCodexLeaderboard): Promise<PublicCodexLeaderboard> {
  if (!serverConfig.leaderboardPeers.length || !serverConfig.leaderboardPeerToken) {
    return local;
  }
  const peerResults = await Promise.all(serverConfig.leaderboardPeers.map(async (peer) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(`${peer}/api/codex/leaderboard?local=true`, {
        headers: { "x-codex-leaderboard-peer-token": serverConfig.leaderboardPeerToken },
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json() as { data?: PublicCodexLeaderboard };
      if (!body.data) throw new Error("响应没有排行榜数据");
      return { data: body.data, error: null as string | null };
    } catch (error) {
      return { data: null, error: `${peer}: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      clearTimeout(timer);
    }
  }));
  const peers = peerResults.flatMap((result) => result.data ? [result.data] : []);
  const errors = [...local.errors, ...peerResults.flatMap((result) => result.error ? [result.error] : [])];
  if (!peers.length) return { ...local, errors };
  return {
    currentCycle: mergeLeaderboardScopes(
      [local.currentCycle, ...peers.map((peer) => peer.currentCycle)],
      [serverConfig.leaderboardAccountLabel, ...peers.map((_, index) => serverConfig.leaderboardPeerLabels[index] || `远端账号 ${index + 1}`)]
    ),
    lifetime: mergeLeaderboardScopes(
      [local.lifetime, ...peers.map((peer) => peer.lifetime)],
      [serverConfig.leaderboardAccountLabel, ...peers.map((_, index) => serverConfig.leaderboardPeerLabels[index] || `远端账号 ${index + 1}`)]
    ),
    updatedAt: new Date().toISOString(),
    errors
  };
}

export async function summarizeLeaderboardFile(
  filePath: string,
  store: ProjectStore,
  resolveSessionOwner: (sessionId: string) => string | null,
  preciseTimestamps = false
): Promise<LeaderboardFileSummary> {
  const uncompressed = fs.existsSync(filePath);
  const stat = await fs.promises.stat(filePath).catch(()=>fs.promises.stat(filePath+'.zst'));
  const prevCursor = uncompressed ? leaderboardIncrementalCursors.get(filePath) : undefined;
  const canResume = Boolean(
    prevCursor
    && prevCursor.preciseTimestamps === preciseTimestamps
    && prevCursor.offset > 0
    && stat.size >= prevCursor.offset
  );
  const usageByKey = canResume
    ? new Map(Array.from(prevCursor!.usageByKey.entries(), ([k, v]) => [k, { ...v }]))
    : new Map<string, LeaderboardFileUsage>();
  let sessionId = canResume ? prevCursor!.sessionId : path.basename(filePath, ".jsonl");
  let userId: string | null = canResume ? prevCursor!.userId : null;
  let model = canResume ? prevCursor!.model : "unknown";
  let effort: string | null = canResume ? prevCursor!.effort : null;
  let startAt: number | null = canResume ? prevCursor!.startAt : null;
  let tokenEventIndex = canResume ? prevCursor!.tokenEventIndex : 0;
  let currentTurnId: string | null = canResume ? prevCursor!.currentTurnId : null;
  let inheritedTurns = canResume ? new Set(prevCursor!.inheritedTurns) : new Set<string>();
  const usageTracker = new ProviderUsageTracker(canResume ? prevCursor!.trackerPrevious : undefined);
  const knownUsers = new Map<string, boolean>();
  const isKnownUser = (id: string): boolean => {
    if (!knownUsers.has(id)) knownUsers.set(id, store.getUser(id) !== null);
    return knownUsers.get(id)!;
  };
  // Only these four record kinds are read below; the byte-level pre-filter keeps every other line
  // (tool results can be megabytes each) from being decoded into a string first.
  const startOffset = canResume ? prevCursor!.offset : 0;
  const lines = stat.size === startOffset
    ? (async function* () {})()
    : billingLines(filePath, ['"session_meta"', '"turn_context"', '"token_count"', '"task_started"'], startOffset);

  for await (const line of lines) {
    if (!line.trim()) continue;
    // Tool results and compressed context can be megabytes each. Billing
    // needs only metadata, turn identity and native token counters.
    if (!line.includes('"session_meta"') && !line.includes('"turn_context"')
      && !line.includes('"token_count"') && !line.includes('"task_started"')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = stringOrNull(record.type);
    const payload = asRecord(record.payload);
    if (type === "session_meta") {
      sessionId = stringOrNull(payload.session_id) ?? stringOrNull(payload.id) ?? sessionId;
      userId = userId ?? resolveSessionOwner(sessionId) ?? userIdFromSessionCwd(stringOrNull(payload.cwd), isKnownUser);
      const parentId = stringOrNull(payload.forked_from_id);
      if (parentId && parentId !== sessionId) {
        const parentPath = await findThreadJsonlPathById(parentId);
        if (!parentPath) throw new Error(`分支来源 ${parentId} 的日志不可用，不能可靠去除继承用量。`);
        inheritedTurns = await inheritedBillingTurnIds(parentPath);
      }
      continue;
    }
    if (type === "turn_context") {
      currentTurnId = stringOrNull(payload.turn_id) ?? currentTurnId;
      userId = userId ?? resolveSessionOwner(sessionId) ?? userIdFromSessionCwd(stringOrNull(payload.cwd), isKnownUser);
      model = stringOrNull(payload.model) ?? model;
      effort = stringOrNull(payload.effort)
        ?? stringOrNull(asRecord(asRecord(payload.collaboration_mode).settings).reasoning_effort)
        ?? effort;
      continue;
    }
    if (type === "event_msg" && payload.type === "task_started") {
      currentTurnId = stringOrNull(payload.turn_id) ?? currentTurnId;
    }
    if (type !== "event_msg" || stringOrNull(payload.type) !== "token_count") continue;
    // Advance cumulative baseline even for inherited turns, before excluding
    // their already-billed work from this fork.
    const normalizedUsage = usageTracker.consume(payload.info);
    if (currentTurnId && inheritedTurns.has(currentTurnId)) continue;
    if (!normalizedUsage) continue;

    const recordTimestamp = stringOrNull(record.timestamp);
    const parsedTimestampMs = recordTimestamp ? Date.parse(recordTimestamp) : Number.NaN;
    const occurredAt = Number.isFinite(parsedTimestampMs) ? Math.floor(parsedTimestampMs / 1000) : null;
    const dayKey = occurredAt === null ? null : naturalDayKey(occurredAt);
    if (Number.isFinite(parsedTimestampMs)) {
      const parsedTimestamp = occurredAt!;
      startAt = startAt === null ? parsedTimestamp : Math.min(startAt, parsedTimestamp);
    }
    if (!userId) {
      userId = resolveSessionOwner(sessionId) ?? userIdFromSessionCwd(stringOrNull(payload.cwd), isKnownUser) ?? "unknown";
    }
    const usage: TokenAccumulator = normalizedUsage;
    if (!usage.totalTokens) continue;
    const primary = asRecord(asRecord(payload.rate_limits).primary);
    const resetAt = safeCount(primary.resets_at) ?? safeCount(primary.resetsAt);
    const key = JSON.stringify([userId, sessionId, model, effort, resetAt, dayKey, preciseTimestamps ? tokenEventIndex++ : null]);
    const existing = usageByKey.get(key);
    if (existing) {
      addTokenAccumulator(existing, usage);
      existing.occurredAt = existing.occurredAt === null || existing.occurredAt === undefined
        ? occurredAt
        : occurredAt === null
          ? existing.occurredAt
          : Math.min(existing.occurredAt, occurredAt);
    } else {
      usageByKey.set(key, { userId, sessionId, model, effort, resetAt, occurredAt, dayKey, ...usage });
    }
  }

  if (uncompressed) {
    leaderboardIncrementalCursors.set(filePath, {
      offset: stat.size,
      preciseTimestamps,
      sessionId,
      userId,
      model,
      effort,
      startAt,
      tokenEventIndex,
      currentTurnId,
      inheritedTurns,
      trackerPrevious: usageTracker.snapshot(),
      usageByKey
    });
  } else {
    leaderboardIncrementalCursors.delete(filePath);
  }
  return { size: stat.size, mtimeMs: stat.mtimeMs, startAt, usage: Array.from(usageByKey.values()), granularity: preciseTimestamps ? "event" : "day", billingVersion: 2, providerUsageVersion: 1 };
}

export async function readCodexLeaderboard(
  source: LeaderboardAccountSource,
  store: ProjectStore,
  apiCycleWindow?: LeaderboardCycleWindow,
  requireDailyBreakdown = false,
  cachedOnly = false
): Promise<PublicCodexLeaderboard> {
  loadLeaderboardFileCache();
  const files = walkJsonlFiles(source.sessionsRoot);
  const currentQuota = source.quota;
  const currentResetAt = source.kind === "api-provider" ? apiCycleWindow?.resetAt ?? null : currentQuota.rateLimits?.primary?.resetsAt ?? null;
  const currentResetWindowMins = source.kind === "api-provider" ? null : currentQuota.rateLimits?.primary?.windowDurationMins ?? null;
  const currentQuotaUsedPercent = source.kind === "api-provider" ? null : currentQuota.rateLimits?.primary?.usedPercent ?? null;
  const currentCycleStartAt = source.kind === "api-provider"
    ? apiCycleWindow?.startAt ?? Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
    : currentResetAt !== null && currentResetWindowMins !== null && currentResetWindowMins > 0
      ? currentResetAt - currentResetWindowMins * 60
      : null;
  const cycleWindow = currentCycleStartAt === null ? null : {
    startAt: currentCycleStartAt,
    resetAt: currentResetAt,
    resetWindowMins: currentResetWindowMins
  };
  const lifetime = new Map<string, AggregateBucket>();
  const currentCycle = new Map<string, AggregateBucket>();
  const errors: string[] = [];
  const ownerUserCache = new Map<string, string | null>();
  let lifetimeStartAt: number | null = null;

  const resolveSessionOwner = (sessionId: string): string | null => {
    if (ownerUserCache.has(sessionId)) {
      return ownerUserCache.get(sessionId) ?? null;
    }
    // Usage of a conversation whose project was later removed stays with its owner.
    const userId = store.getThreadAttributionUserId(sessionId)?.trim() || null;
    ownerUserCache.set(sessionId, userId);
    return userId;
  };

  let cacheChanged = false;
  const liveFiles = new Set(files);
  for (const filePath of files) {
    try {
      if(cachedOnly&&!leaderboardFileCache.has(filePath)){errors.push('部分会话统计正在后台更新');continue;}
      const cachedSummary=leaderboardFileCache.get(filePath);
      const stat = cachedOnly&&cachedSummary?{size:cachedSummary.size,mtimeMs:cachedSummary.mtimeMs}:await fs.promises.stat(filePath).catch(()=>fs.promises.stat(filePath+'.zst'));
      let summary = leaderboardFileCache.get(filePath);
      if (!cachedOnly && summary && summary.billingVersion !== 2 && fs.existsSync(filePath) && !sessionMetadataFromFileStart(filePath)?.forked_from_id) {
        // Existing non-fork summaries remain valid: avoid reparsing the full
        // historical corpus merely to correct copied fork records.
        summary.billingVersion = 2;
        cacheChanged = true;
      }
      const needsCurrentCycleDailyBreakdown = requireDailyBreakdown && Boolean(
        summary
        && currentCycleStartAt !== null
        && stat.mtimeMs >= currentCycleStartAt * 1000
        && summary.usage.some((entry) => entry.dayKey === undefined)
      );
      const needsEventTimestamps = source.kind === "api-provider" && summary?.granularity !== "event";
      const needsProviderUsage = source.kind === "api-provider" && summary?.providerUsageVersion !== 1;
      const deferLargeRescan = Boolean(summary && summary.billingVersion === 2 && !needsCurrentCycleDailyBreakdown && !needsEventTimestamps && !needsProviderUsage
        && stat.size > LEADERBOARD_LARGE_FILE_BYTES && Date.now() - (leaderboardScanAt.get(filePath) ?? 0) < LEADERBOARD_LARGE_RESCAN_MS);
      if (!cachedOnly&&!deferLargeRescan&&(!summary || summary.billingVersion !== 2 || summary.size !== stat.size || summary.mtimeMs !== stat.mtimeMs || needsCurrentCycleDailyBreakdown || needsEventTimestamps || needsProviderUsage)) {
        console.info("leaderboard.scan", { accountId: source.id, file: path.basename(filePath), bytes: stat.size });
        leaderboardScanAt.set(filePath, Date.now());
        summary = await summarizeLeaderboardFile(filePath, store, resolveSessionOwner, source.kind === "api-provider");
        leaderboardFileCache.set(filePath, summary);
        cacheChanged = true;
      }
      if(!summary)continue;
      if (!cachedOnly&&fs.existsSync(filePath)&&summary.usage.some((entry) => entry.userId === "unknown")) {
        const cwdUser = userIdFromSessionCwd(sessionCwdFromFileStart(await readableRolloutPath(filePath)), (id) => store.getUser(id) !== null);
        if (cwdUser) {
          for (const entry of summary.usage) {
            if (entry.userId === "unknown") entry.userId = cwdUser;
          }
          cacheChanged = true;
        }
      }
      if (summary.startAt !== null) {
        lifetimeStartAt = lifetimeStartAt === null ? summary.startAt : Math.min(lifetimeStartAt, summary.startAt);
      }
      for (const entry of summary.usage) {
        const owner = resolveSessionOwner(entry.sessionId) ?? entry.userId;
        recordUsage(lifetime, owner, entry.sessionId, entry.model, entry.effort, entry);
        if (cycleWindow && usageInLeaderboardCycle(entry, source.kind, cycleWindow)) {
          recordUsage(currentCycle, owner, entry.sessionId, entry.model, entry.effort, entry);
        }
      }
    } catch (error) {
      errors.push(`${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const cachedPath of leaderboardFileCache.keys()) {
    if (cachedPath.startsWith(`${source.sessionsRoot}${path.sep}`) && !liveFiles.has(cachedPath)) {
      leaderboardFileCache.delete(cachedPath);
      leaderboardIncrementalCursors.delete(cachedPath);
      cacheChanged = true;
    }
  }
  if (cacheChanged) schedulePersistLeaderboardFileCache();

  return {
    currentCycle: finalizeLeaderboardScope(currentCycle, {
      totalQuotaUsedPercent: currentQuotaUsedPercent,
      resetAt: currentResetAt,
      resetWindowMins: currentResetWindowMins,
      startAt: currentCycleStartAt
    }),
    lifetime: finalizeLeaderboardScope(lifetime, {
      totalQuotaUsedPercent: null,
      resetAt: null,
      resetWindowMins: null,
      startAt: lifetimeStartAt
    }),
    updatedAt: new Date().toISOString(),
    errors: [...new Set(errors)]
  };
}

export async function readCachedCodexLeaderboard(
  sources: LeaderboardAccountSource[],
  store: ProjectStore,
  forceRefresh = false,
  includePeers = true,
  claudeDirectory?:string
): Promise<PublicCodexLeaderboard> {
  const now = Date.now();
  const resetKey = sources.map((source) => `${source.id}:${source.quota.rateLimits?.primary?.resetsAt ?? "none"}:${contributesLeaderboardQuota(source)}`).join("|");
  if (!forceRefresh && leaderboardCache && leaderboardCache.expiresAt > now && leaderboardCache.resetKey === resetKey) {
    return leaderboardCache.data;
  }
  if (leaderboardRefreshInFlight) {
    return leaderboardRefreshInFlight;
  }
  const refresh = (async () => {
    let claudeEntries=cachedClaudeBilling(claudeDirectory),claudeError='';
    try{claudeEntries=await readClaudeBilling(claudeDirectory);}catch(error){claudeError=error instanceof Error?error.message:String(error);}
    const apiCycleWindow = apiLeaderboardCycleWindow(
      sources.filter(contributesLeaderboardQuota).map((source) => ({
        resetAt: source.quota.rateLimits?.primary?.resetsAt ?? null,
        resetWindowMins: source.quota.rateLimits?.primary?.windowDurationMins ?? null
      })),
      Math.floor(Date.now() / 1000)
    );
    const boards: PublicCodexLeaderboard[] = [];
    for (const source of sources) boards.push(await readCodexLeaderboard(source, store, apiCycleWindow));
    const local = mergeClaudeTokens(boards, sources,claudeEntries,apiCycleWindow);
    if(claudeError)local.errors.push(claudeError);
    return applyAccruedTrackedQuota(local, sources, readTrackedQuotaLedger(), serverConfig.trackedQuotaUser);
  })()
    .then((local) => includePeers ? mergePeerLeaderboards(local) : local)
    .then((data) => {
      leaderboardCache = { data, expiresAt: Date.now() + leaderboardCacheTtlMs, resetKey };
      return data;
    })
    .finally(() => {
      leaderboardRefreshInFlight = null;
    });
  leaderboardRefreshInFlight = refresh;
  return refresh;
}

export async function leaderboardAccountSources(bridge: CodexBridge, forceRefresh: boolean): Promise<LeaderboardAccountSource[]> {
  if (isAccountPoolBridge(bridge)) {
    const snapshots = await bridge.refreshAccountData(forceRefresh);
    return snapshots.map((entry) => ({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      sessionsRoot: path.join(entry.codexHome, "sessions"),
      quota: sanitizeCodexQuota(entry.account, entry.limits, entry.usage, entry.errors)
    }));
  }
  return [{
    id: serverConfig.leaderboardAccountLabel,
    label: serverConfig.leaderboardAccountLabel,
    kind: "codex-account",
    sessionsRoot: path.join(process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/home/example-user", ".codex"), "sessions"),
    quota: await readCachedCodexQuota(bridge, forceRefresh)
  }];
}

function sameTrackedUser(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase("en-US") === right.trim().toLocaleLowerCase("en-US");
}

export function allowedAccountForUser(userId: string): string | null {
  return serverConfig.trackedQuotaEnforce && serverConfig.trackedQuotaAllowedAccountId && sameTrackedUser(userId, serverConfig.trackedQuotaUser)
    ? serverConfig.trackedQuotaAllowedAccountId
    : null;
}

/** Cached accounting is retained, but a deployment must not reuse old policy flags. */
export function withCurrentTrackedQuotaPolicy(usage: PublicTrackedQuotaUsage): PublicTrackedQuotaUsage {
  const dailyLimitEnforced = serverConfig.trackedQuotaEnforce && !serverConfig.trackedQuotaAllowedAccountId;
  return {
    ...usage,
    dailyLimitPercent: serverConfig.trackedQuotaDailyLimitPercent,
    dailyLimitEnforced,
    unlimitedAccountId: serverConfig.trackedQuotaAllowedAccountId || null,
    blocked: dailyLimitEnforced && usage.todayQuotaPercent >= serverConfig.trackedQuotaDailyLimitPercent
  };
}

async function buildTrackedQuotaUsage(
  bridge: CodexBridge,
  store: ProjectStore,
  forceRefresh: boolean
): Promise<PublicTrackedQuotaUsage> {
  const sources = await leaderboardAccountSources(bridge, forceRefresh);
  const today = naturalDayKey(Math.floor(Date.now() / 1000));
  const trackedUser = serverConfig.trackedQuotaUser;
  const accounts: PublicTrackedQuotaAccount[] = [];
  const dayAccounts = new Map<string, PublicTrackedQuotaDayAccount[]>();
  const errors: string[] = [];
  const ledgerAccounts = readTrackedQuotaLedger();
  // Share the single background billing scan with the leaderboard. Quota
  // viewers must not each replay the same multi-gigabyte corpus in parallel.
  const claudeDirectory=getClaudeService(bridge)?.config.storageDirectory;
  void readCachedCodexLeaderboard(sources,store,false,false,claudeDirectory).catch(error=>console.warn('trackedQuota.background',error instanceof Error?error.message:String(error)));
  const previousDisplay = trackedQuotaCache?.data ?? (() => {
    try {
      return JSON.parse(fs.readFileSync(trackedQuotaCachePath, "utf8")) as PublicTrackedQuotaUsage;
    } catch {
      return null;
    }
  })();

  for (const source of sources) {
    const board = await readCodexLeaderboard(source, store, undefined, true, true);
    errors.push(...board.errors.map((error) => `${source.label}: ${error}`));
    const cycle = board.currentCycle;
    const accountUsedPercent = cycle.quotaUsedPercent;
    const trackedCycle = cycle.users.find((entry) => sameTrackedUser(entry.userId, trackedUser));
    const dailyUserTotals = new Map<string, number>();

    for (const filePath of walkJsonlFiles(source.sessionsRoot)) {
      const summary = leaderboardFileCache.get(filePath);
      if (!summary) continue;
      for (const entry of summary.usage) {
        if (!entry.dayKey || cycle.resetAt === null || entry.resetAt === null || Math.abs(entry.resetAt - cycle.resetAt) > leaderboardResetDriftSeconds) continue;
        if (sameTrackedUser(entry.userId, trackedUser)) {
          dailyUserTotals.set(entry.dayKey, (dailyUserTotals.get(entry.dayKey) ?? 0) + entry.totalTokens);
        }
      }
    }

    const previousLedger = ledgerAccounts[source.id];
    const previousAccount = previousDisplay?.userId === trackedUser
      ? previousDisplay.accounts.find((entry) => entry.accountId === source.id && entry.resetAt === cycle.resetAt)
      : null;
    const initialDailyPercent = Object.fromEntries(
      (previousAccount ? previousDisplay?.days ?? [] : [])
        .map((day) => [day.date, day.accounts.find((entry) => entry.accountId === source.id)?.quotaPercent ?? 0])
    );
    if (cycle.resetAt !== null && accountUsedPercent !== null) {
      ledgerAccounts[source.id] = advanceTrackedQuotaLedger(
        previousLedger ?? null,
        {
          resetAt: cycle.resetAt,
          quotaPercent: accountUsedPercent,
          totalTokens: cycle.totalTokens,
          userTokens: trackedCycle?.totalTokens ?? 0,
          dailyUserTokens: Object.fromEntries(dailyUserTotals),
          observedAt: Date.now()
        },
        {
          cyclePercent: previousAccount?.userCycleQuotaPercent
            ?? estimatedQuotaPercent(trackedCycle?.totalTokens ?? 0, cycle.totalTokens, accountUsedPercent),
          dailyPercent: Object.keys(initialDailyPercent).length
            ? initialDailyPercent
            : Object.fromEntries(Array.from(dailyUserTotals, ([date, tokens]) => [
              date,
              estimatedQuotaPercent(tokens, cycle.totalTokens, accountUsedPercent)
            ]))
        }
      );
    }
    const ledger = ledgerAccounts[source.id]?.resetAt === cycle.resetAt ? ledgerAccounts[source.id] : null;

    for (const [date, userTokens] of dailyUserTotals) {
      const quotaPercent = round2(ledger?.dailyQuotaPercent[date]
        ?? estimatedQuotaPercent(userTokens, cycle.totalTokens, accountUsedPercent)) ?? 0;
      const list = dayAccounts.get(date) ?? [];
      list.push({ accountId: source.id, accountLabel: source.label, userTokens, quotaPercent });
      dayAccounts.set(date, list);
    }

    const todayTokens = dailyUserTotals.get(today) ?? 0;
    accounts.push({
      accountId: source.id,
      accountLabel: source.label,
      cycleStartAt: cycle.startAt,
      resetAt: cycle.resetAt,
      accountUsedPercent,
      accountRemainingPercent: accountUsedPercent === null ? null : round2(Math.max(0, 100 - accountUsedPercent)),
      userCycleTokens: trackedCycle?.totalTokens ?? 0,
      userCycleQuotaPercent: round2(ledger?.userCycleQuotaPercent
        ?? estimatedQuotaPercent(trackedCycle?.totalTokens ?? 0, cycle.totalTokens, accountUsedPercent)) ?? 0,
      todayTokens,
      todayQuotaPercent: round2(ledger?.dailyQuotaPercent[today]
        ?? estimatedQuotaPercent(todayTokens, cycle.totalTokens, accountUsedPercent)) ?? 0
    });
  }

  let claudeEntries=cachedClaudeBilling(claudeDirectory);
  try{claudeEntries=await readClaudeBilling(claudeDirectory);}catch(error){errors.push(error instanceof Error?error.message:String(error));}
  const claudeUser=claudeEntries.filter(entry=>sameTrackedUser(entry.userId,trackedUser));
  if(claudeEntries.length){
    const daily=new Map<string,number>();for(const entry of claudeUser){const day=naturalDayKey(Math.floor(entry.at/1000));daily.set(day,(daily.get(day)??0)+entry.totalTokens);}
    for(const [date,tokens]of daily){const list=dayAccounts.get(date)??[];list.push({accountId:'reclaude',accountLabel:'ReClaude',userTokens:tokens,quotaPercent:0});dayAccounts.set(date,list);}
    accounts.push({accountId:'reclaude',accountLabel:'ReClaude',independentTokens:true,cycleStartAt:null,resetAt:null,accountUsedPercent:null,accountRemainingPercent:null,
      userCycleTokens:claudeUser.reduce((sum,entry)=>sum+entry.totalTokens,0),userCycleQuotaPercent:0,todayTokens:daily.get(today)??0,todayQuotaPercent:0});
  }
  persistTrackedQuotaLedger(ledgerAccounts);

  const days = Array.from(dayAccounts.entries())
    .map(([date, dayEntries]) => ({
      date,
      userTokens: dayEntries.reduce((sum, entry) => sum + entry.userTokens, 0),
      quotaPercent: round2(dayEntries.reduce((sum, entry) => sum + entry.quotaPercent, 0)) ?? 0,
      accounts: [...dayEntries].sort((left, right) => left.accountLabel.localeCompare(right.accountLabel))
    }))
    .sort((left, right) => right.date.localeCompare(left.date));
  const todayQuotaPercent = round2(accounts.reduce((sum, account) => sum + account.todayQuotaPercent, 0)) ?? 0;
  return {
    userId: trackedUser,
    timeZone: serverConfig.trackedQuotaTimeZone,
    today,
    dailyLimitPercent: serverConfig.trackedQuotaDailyLimitPercent,
    dailyLimitEnforced: serverConfig.trackedQuotaEnforce && !serverConfig.trackedQuotaAllowedAccountId,
    unlimitedAccountId: serverConfig.trackedQuotaAllowedAccountId || null,
    todayQuotaPercent,
    blocked: serverConfig.trackedQuotaEnforce && !serverConfig.trackedQuotaAllowedAccountId && todayQuotaPercent >= serverConfig.trackedQuotaDailyLimitPercent,
    accounts,
    days,
    updatedAt: new Date().toISOString(),
    errors
  };
}

export async function readTrackedQuotaUsage(
  bridge: CodexBridge,
  store: ProjectStore,
  forceRefresh = false
): Promise<PublicTrackedQuotaUsage> {
  loadTrackedQuotaDiskCache();
  const startRefresh = (refreshAccountQuota: boolean) => {
    if (trackedQuotaRefreshInFlight) return trackedQuotaRefreshInFlight;
    trackedQuotaRefreshInFlight = buildTrackedQuotaUsage(bridge, store, refreshAccountQuota)
    .then((data) => {
      trackedQuotaCache = { data, expiresAt: Date.now() + trackedQuotaCacheTtlMs };
      persistTrackedQuotaDiskCache(data);
      return data;
    })
    .finally(() => {
      trackedQuotaRefreshInFlight = null;
    });
    return trackedQuotaRefreshInFlight;
  };
  if (!forceRefresh && trackedQuotaCache) {
    if (trackedQuotaCache.expiresAt <= Date.now()) {
      // Stale-while-revalidate: opening the panel never waits for a JSONL scan.
      void startRefresh(false).catch((error) => {
        console.warn(`Tracked quota background refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return trackedQuotaCache.data;
  }
  return startRefresh(forceRefresh);
}

export function invalidateTrackedQuotaCacheForUser(userId: string): void {
  if (trackedQuotaCache && sameTrackedUser(userId, serverConfig.trackedQuotaUser)) {
    trackedQuotaCache.expiresAt = 0;
  }
}

async function readTrackedQuotaUsageForEnforcement(
  bridge: CodexBridge,
  store: ProjectStore
): Promise<PublicTrackedQuotaUsage> {
  loadTrackedQuotaDiskCache();
  if (trackedQuotaCache && trackedQuotaCache.data.today === naturalDayKey(Math.floor(Date.now() / 1000)) && trackedQuotaCache.expiresAt > Date.now()) return trackedQuotaCache.data;
  if (trackedQuotaRefreshInFlight) return trackedQuotaRefreshInFlight;
  trackedQuotaRefreshInFlight = buildTrackedQuotaUsage(bridge, store, false)
    .then((data) => {
      trackedQuotaCache = { data, expiresAt: Date.now() + trackedQuotaCacheTtlMs };
      persistTrackedQuotaDiskCache(data);
      return data;
    })
    .finally(() => {
      trackedQuotaRefreshInFlight = null;
    });
  return trackedQuotaRefreshInFlight;
}

export async function assertTrackedUserQuotaAvailable(
  bridge: CodexBridge,
  store: ProjectStore,
  userId: string,
  threadId?: string
): Promise<void> {
  if (isDeletedWebUser(userId)) throw new AppError("authentication_failed", "网页账号已删除，不能继续发起回答。");
  if (!serverConfig.trackedQuotaEnforce || !serverConfig.trackedQuotaUser || !sameTrackedUser(userId, serverConfig.trackedQuotaUser)) return;
  const allowedAccountId = allowedAccountForUser(userId);
  if (allowedAccountId) {
    if (!isAccountPoolBridge(bridge) || !bridge.hasAccount(allowedAccountId)) {
      throw new Error(`${userId} 的专用账号 ${allowedAccountId} 当前不可用。`);
    }
    if (threadId) {
      const account = await bridge.resolveThreadAccount(threadId);
      if (account.id !== allowedAccountId) {
        throw new Error(`${userId} 只能使用 ${allowedAccountId}；此会话属于 ${account.label}，可查看历史或迁移后继续。`);
      }
    }
    return;
  }
  const usage = await readTrackedQuotaUsageForEnforcement(bridge, store);
  assertTrackedDailyQuotaWithinLimit(usage);
}

export function assertTrackedDailyQuotaWithinLimit(usage: Pick<PublicTrackedQuotaUsage,"userId"|"todayQuotaPercent"|"dailyLimitPercent">): void {
  if (!Number.isFinite(usage.todayQuotaPercent) || usage.todayQuotaPercent < 0 || !Number.isFinite(usage.dailyLimitPercent) || usage.dailyLimitPercent <= 0) {
    throw new Error(`${usage.userId} 今日额度状态暂时无法核实，暂不能发起新回答，请稍后重试。`);
  }
  if (usage.todayQuotaPercent >= usage.dailyLimitPercent) {
    throw new Error(
      `${usage.userId} 今日估算额度占用已达 ${usage.todayQuotaPercent.toFixed(2)}%，超过每日 ${usage.dailyLimitPercent.toFixed(2)}% 上限；今日可查看历史，但不能继续发起回答。`
    );
  }
}
