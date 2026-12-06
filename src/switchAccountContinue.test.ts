import { describe, expect, it } from "vitest";
import { isUpstreamCapacityRetry, pickAlternateAccount, switchAccountBranchTurnId } from "./switchAccountContinue";
import type { CodexAccountPool, CodexAccountPoolAccount } from "./types";

const limits = (usedPercent: number | null) => usedPercent === null ? null : { primary: { usedPercent }, secondary: { usedPercent: 0 } };
const account = (id: string, usedPercent: number | null, extra: Partial<CodexAccountPoolAccount> = {}) => ({
  id, label: id, kind: "codex-account", health: "ready", selectedForNewThreads: false, assignedThreadCount: 0, activeRequests: 0,
  lastError: null, lastCheckedAt: null, quota: { rateLimits: limits(usedPercent) }, ...extra
}) as unknown as CodexAccountPoolAccount;
const pool = (accounts: CodexAccountPoolAccount[], currentThreadAccountId = "a") => ({ strategy: "highest-remaining-sticky-thread", currentThreadAccountId, accounts, updatedAt: "" }) as CodexAccountPool;

describe("isUpstreamCapacityRetry", () => {
  it("only matches the model-at-capacity upstream retry", () => {
    const base = { threadId: "t", turnId: "u", silentForMs: 0 };
    expect(isUpstreamCapacityRetry({ ...base, state: "upstream_retry", message: "模型请求遇到OpenAI 服务端返回「模型容量不足」(Selected model is at capacity)" })).toBe(true);
    expect(isUpstreamCapacityRetry({ ...base, state: "upstream_retry", message: "上游连接失败（timeout）" })).toBe(false);
    expect(isUpstreamCapacityRetry({ ...base, state: "stream_retrying", message: "at capacity" })).toBe(false);
    expect(isUpstreamCapacityRetry(undefined)).toBe(false);
  });
  it("is withheld while the pool's fast retry is still trying this account", () => {
    const base = { threadId: "t", turnId: "u", silentForMs: 0, state: "upstream_retry" };
    expect(isUpstreamCapacityRetry({ ...base, message: "上游容量不足，正在快速重试（第 2/4 次）。", fastRetry: { attempt: 2, maxAttempts: 4 } })).toBe(false);
    expect(isUpstreamCapacityRetry({ ...base, message: "模型请求遇到OpenAI 服务端返回「模型容量不足」，Codex 将在约 6 分钟后自动重试（第 1/5 次）。" })).toBe(true);
  });
});

describe("pickAlternateAccount", () => {
  it("picks another healthy account with the most allowance left", () => {
    const picked = pickAlternateAccount(pool([account("a", 10), account("b", 60), account("c", 20)]), "a");
    expect(picked?.id).toBe("c");
  });

  it("skips the current, degraded, blocked, API and exhausted accounts", () => {
    const accounts = [
      account("a", 0), account("b", 100), account("c", 0, { health: "degraded" }), account("d", 0, { routingBlocked: true }),
      account("e", 0, { kind: "api-provider" }), account("f", null)
    ];
    expect(pickAlternateAccount(pool(accounts), "a")?.id).toBe("f");
    expect(pickAlternateAccount(pool(accounts.slice(0, 5)), "a")).toBeNull();
    expect(pickAlternateAccount(null, "a")).toBeNull();
  });
});

describe("switchAccountBranchTurnId", () => {
  it("branches from the finished turn right before the stuck one", () => {
    const turns = [
      { id: "1", status: "completed", completedAt: 1 },
      { id: "2", status: "failed", completedAt: null },
      { id: "3", status: "inProgress", completedAt: null }
    ];
    expect(switchAccountBranchTurnId(turns, "3")).toBe("2");
    expect(switchAccountBranchTurnId(turns.slice(2), "3")).toBeNull();
    expect(switchAccountBranchTurnId(turns.slice(0, 1), "missing")).toBe("1");
  });
});
