// Codex quota / skills / MCP status readers and sanitizers (moved verbatim from routes.ts).
import type { CodexBridge } from "./codexBridge.js";
import { isAccountPoolBridge } from "./accountPoolBridge.js";
import { asRecord, stringOrNull, numberOrNull } from "./routeUtils.js";

type PublicRateLimitWindow = {
  usedPercent: number | null;
  windowDurationMins: number | null;
  resetsAt: number | null;
};

type PublicRateLimitSnapshot = {
  limitId: string | null;
  limitName: string | null;
  primary: PublicRateLimitWindow | null;
  secondary: PublicRateLimitWindow | null;
  credits: { hasCredits: boolean | null; unlimited: boolean | null; balance: string | null } | null;
  individualLimit: { limit: string | null; used: string | null; remainingPercent: number | null; resetsAt: number | null } | null;
  planType: string | null;
  rateLimitReachedType: string | null;
};

export type PublicCodexQuota = {
  account: { type: string | null; planType: string | null } | null;
  rateLimits: PublicRateLimitSnapshot | null;
  rateLimitsByLimitId: Record<string, PublicRateLimitSnapshot>;
  resetCredits: { availableCount: number | null } | null;
  usage: {
    summary: {
      lifetimeTokens: number | null;
      peakDailyTokens: number | null;
      longestRunningTurnSec: number | null;
      currentStreakDays: number | null;
      longestStreakDays: number | null;
    } | null;
    dailyUsageBuckets: Array<{ startDate: string; tokens: number | null }>;
  } | null;
  errors: string[];
  updatedAt: string;
};

// All Web users share the same locally logged-in Codex account.  Polling quota
// from every browser without a short shared cache would create redundant MCP
// requests and can itself make the quota display slow or unreliable.
const codexQuotaCacheTtlMs = 180_000;
let codexQuotaCache: { data: PublicCodexQuota; expiresAt: number } | null = null;
let codexQuotaRefreshInFlight: Promise<PublicCodexQuota> | null = null;

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function safeCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}

function sanitizeRateLimitWindow(value: unknown): PublicRateLimitWindow | null {
  const record = asRecord(value);
  if (!Object.keys(record).length) {
    return null;
  }
  return {
    usedPercent: numberOrNull(record.usedPercent),
    windowDurationMins: numberOrNull(record.windowDurationMins),
    resetsAt: numberOrNull(record.resetsAt)
  };
}

function sanitizeRateLimitSnapshot(value: unknown): PublicRateLimitSnapshot | null {
  const record = asRecord(value);
  if (!Object.keys(record).length) {
    return null;
  }
  const credits = asRecord(record.credits);
  const individualLimit = asRecord(record.individualLimit);
  return {
    limitId: stringOrNull(record.limitId),
    limitName: stringOrNull(record.limitName),
    primary: sanitizeRateLimitWindow(record.primary),
    secondary: sanitizeRateLimitWindow(record.secondary),
    credits: Object.keys(credits).length
      ? {
          hasCredits: booleanOrNull(credits.hasCredits),
          unlimited: booleanOrNull(credits.unlimited),
          balance: stringOrNull(credits.balance)
        }
      : null,
    individualLimit: Object.keys(individualLimit).length
      ? {
          limit: stringOrNull(individualLimit.limit),
          used: stringOrNull(individualLimit.used),
          remainingPercent: numberOrNull(individualLimit.remainingPercent),
          resetsAt: numberOrNull(individualLimit.resetsAt)
        }
      : null,
    planType: stringOrNull(record.planType),
    rateLimitReachedType: stringOrNull(record.rateLimitReachedType)
  };
}

export function sanitizeCodexQuota(accountResult: unknown, limitsResult: unknown, usageResult: unknown, errors: string[]): PublicCodexQuota {
  const accountRecord = asRecord(asRecord(accountResult).account);
  const limitsRecord = asRecord(limitsResult);
  const usageRecord = asRecord(usageResult);
  const byLimitIdRecord = asRecord(limitsRecord.rateLimitsByLimitId);
  const rateLimitsByLimitId: Record<string, PublicRateLimitSnapshot> = {};
  for (const [limitId, snapshot] of Object.entries(byLimitIdRecord)) {
    const sanitized = sanitizeRateLimitSnapshot(snapshot);
    if (sanitized) {
      rateLimitsByLimitId[limitId] = sanitized;
    }
  }
  const usageSummary = asRecord(usageRecord.summary);
  const buckets = Array.isArray(usageRecord.dailyUsageBuckets) ? usageRecord.dailyUsageBuckets : [];
  const resetCredits = asRecord(limitsRecord.rateLimitResetCredits);
  return {
    account: Object.keys(accountRecord).length
      ? {
          type: stringOrNull(accountRecord.type),
          planType: stringOrNull(accountRecord.planType)
        }
      : null,
    rateLimits: sanitizeRateLimitSnapshot(limitsRecord.rateLimits),
    rateLimitsByLimitId,
    resetCredits: Object.keys(resetCredits).length ? { availableCount: safeCount(resetCredits.availableCount) } : null,
    usage: Object.keys(usageRecord).length
      ? {
          summary: Object.keys(usageSummary).length
            ? {
                lifetimeTokens: safeCount(usageSummary.lifetimeTokens),
                peakDailyTokens: safeCount(usageSummary.peakDailyTokens),
                longestRunningTurnSec: safeCount(usageSummary.longestRunningTurnSec),
                currentStreakDays: safeCount(usageSummary.currentStreakDays),
                longestStreakDays: safeCount(usageSummary.longestStreakDays)
              }
            : null,
          dailyUsageBuckets: buckets.slice(-30).map((bucket) => {
            const record = asRecord(bucket);
            return {
              startDate: stringOrNull(record.startDate) ?? "",
              tokens: safeCount(record.tokens)
            };
          }).filter((bucket) => bucket.startDate)
        }
      : null,
    errors,
    updatedAt: new Date().toISOString()
  };
}

async function readCodexQuota(bridge: CodexBridge): Promise<PublicCodexQuota> {
  const errors: string[] = [];
  // Let Codex refresh an expired access token before quota requests use it.
  const [accountSettled] = await Promise.allSettled([
    bridge.request("account/read", { refreshToken: true }, 30_000)
  ]);
  const [limitsSettled, usageSettled] = await Promise.allSettled([
    bridge.request("account/rateLimits/read", undefined, 30_000),
    bridge.request("account/usage/read", undefined, 30_000)
  ]);

  const account = accountSettled.status === "fulfilled" ? accountSettled.value : {};
  const limits = limitsSettled.status === "fulfilled" ? limitsSettled.value : {};
  const usage = usageSettled.status === "fulfilled" ? usageSettled.value : {};
  for (const [name, settled] of [["account", accountSettled], ["rateLimits", limitsSettled], ["usage", usageSettled]] as const) {
    if (settled.status === "rejected") {
      errors.push(`${name}: ${settled.reason instanceof Error ? settled.reason.message : String(settled.reason)}`);
    }
  }
  return sanitizeCodexQuota(account, limits, usage, errors);
}

export async function readCachedCodexQuota(bridge: CodexBridge, forceRefresh = false): Promise<PublicCodexQuota> {
  if (isAccountPoolBridge(bridge)) {
    // Legacy clients still use /quota. Route them through the pool's same
    // single-flight and native-owned auth instead of forcing a separate OAuth
    // refresh or assembling account/limits/usage from different accounts.
    const snapshots = await bridge.refreshAccountData(forceRefresh);
    const selected = snapshots.find(entry => entry.selectedForNewThreads && entry.kind !== "api-provider")
      ?? snapshots.find(entry => entry.kind !== "api-provider");
    if (!selected) throw new Error("No OpenAI account is available for quota details.");
    return sanitizeCodexQuota(selected.account, selected.limits, selected.usage, selected.errors);
  }
  const now = Date.now();
  if (!forceRefresh && codexQuotaCache && codexQuotaCache.expiresAt > now) {
    return codexQuotaCache.data;
  }
  if (codexQuotaRefreshInFlight) {
    return codexQuotaRefreshInFlight;
  }

  const refresh = readCodexQuota(bridge)
    .then((data) => {
      codexQuotaCache = { data, expiresAt: Date.now() + codexQuotaCacheTtlMs };
      return data;
    })
    .finally(() => {
      codexQuotaRefreshInFlight = null;
    });
  codexQuotaRefreshInFlight = refresh;
  return refresh;
}

type PublicSkill = {
  name: string;
  displayName: string;
  shortDescription: string | null;
  description: string;
  scope: string | null;
  enabled: boolean;
  defaultPrompt: string | null;
};

function sanitizeSkill(entry: unknown): PublicSkill | null {
  const record = asRecord(entry);
  const name = stringOrNull(record.name);
  if (!name) {
    return null;
  }
  const iface = asRecord(record.interface);
  return {
    name,
    displayName: stringOrNull(iface.displayName) ?? name,
    shortDescription: stringOrNull(record.shortDescription) ?? stringOrNull(iface.shortDescription),
    description: stringOrNull(record.description) ?? "",
    scope: stringOrNull(record.scope),
    enabled: Boolean(record.enabled),
    defaultPrompt: stringOrNull(iface.defaultPrompt)
  };
}

export function sanitizeSkillsList(result: unknown): { data: PublicSkill[]; errors: Array<{ cwd: string; path: string; message: string }> } {
  const records = Array.isArray(asRecord(result).data) ? (asRecord(result).data as unknown[]) : [];
  const skillsByName = new Map<string, PublicSkill>();
  const errors: Array<{ cwd: string; path: string; message: string }> = [];
  for (const group of records) {
    const groupRecord = asRecord(group);
    const cwd = stringOrNull(groupRecord.cwd) ?? "";
    const skills = Array.isArray(groupRecord.skills) ? groupRecord.skills : [];
    for (const skill of skills) {
      const sanitized = sanitizeSkill(skill);
      if (sanitized) {
        skillsByName.set(sanitized.name, sanitized);
      }
    }
    const groupErrors = Array.isArray(groupRecord.errors) ? groupRecord.errors : [];
    for (const error of groupErrors) {
      const errorRecord = asRecord(error);
      errors.push({
        cwd,
        path: stringOrNull(errorRecord.path) ?? "",
        message: stringOrNull(errorRecord.message) ?? "Unknown skill error"
      });
    }
  }
  return {
    data: Array.from(skillsByName.values()).sort((left, right) => left.name.localeCompare(right.name)),
    errors
  };
}

export function sanitizeMcpServerStatus(result: unknown) {
  const root = asRecord(result);
  const entries = Array.isArray(root.data) ? root.data : [];
  return {
    data: entries.slice(0, 100).map((entry) => {
      const server = asRecord(entry);
      return {
        name: typeof server.name === "string" ? server.name.slice(0, 128) : "未命名 MCP",
        pluginId: typeof server.pluginId === "string" ? server.pluginId.slice(0, 128) : null,
        runtimeStatus: typeof server.runtimeStatus === "string" ? server.runtimeStatus : null,
        authStatus: typeof server.authStatus === "string" ? server.authStatus : "unknown",
        toolCount: Object.keys(asRecord(server.tools)).length,
        toolNames: Object.keys(asRecord(server.tools)).slice(0, 100).map(name => name.slice(0, 256))
      };
    }),
    nextCursor: typeof root.nextCursor === "string" ? root.nextCursor : null,
    sharedRuntimeWarning: "Codex 额度账号运行时由多人共享；此处只显示状态，不开放外部账号授权。"
  };
}
