import { codexHasAllowance, codexHasCredits, codexRemainingPercent } from "../shared/codexAllowance";
import type { CodexAccountPool, CodexAccountPoolAccount, Turn } from "./types";
import type { TurnProgress } from "./turnProgress";
import type { ProviderFailureNotice } from "./providerFailure";

/** Why the conversation's account cannot take this turn while another pool account can. */
export type AccountSwitchReason = "reauth" | "quota";

/** One-click "换号继续" offered at the error itself (no dialog). */
export interface AccountSwitchOffer {
  threadId: string;
  projectId: string;
  reason: AccountSwitchReason;
  message: string;
  /** Prompt as submitted (with upload references) when the turn never started. */
  prompt: string;
  visiblePrompt: string;
  /** The failed turn to leave out of the branch; null when turn/start was refused. */
  failedTurnId: string | null;
}

/** Shown in the branch after a switch: where it came from, and how to go back. */
export interface AccountSwitchReceipt {
  sourceThreadId: string;
  branchThreadId: string;
  projectId: string;
  sourceLabel: string | null;
  targetLabel: string;
  prompt: string;
  resent: boolean;
}

/** Turn-start refusals from the pool (see accountPoolBridge assertAccountServesTurns). */
export function accountSwitchReasonForAppError(error: unknown): AccountSwitchReason | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
  if (code === "account_reauth_required") return "reauth";
  if (code === "account_quota_exhausted") return "quota";
  return null;
}

/** A GPT turn that failed because its account is signed out or out of allowance. Other
 * providers (Ark, ReClaude) are not pool accounts, so switching would not help. */
export function accountSwitchReasonForFailure(notice: ProviderFailureNotice | null): AccountSwitchReason | null {
  if (!notice || !/^gpt-/.test(notice.model)) return null;
  if (notice.kind === "auth") return "reauth";
  return notice.kind === "limit" && notice.limitType === "quota" ? "quota" : null;
}

/** A refused turn/start is shown by the one-click switch banner; the recovery notice for the
 * same error (no interrupted turn, no retry job) would only repeat it. */
export function withoutRefusedStart<T extends { interruption?: unknown; job?: unknown | null }>(state: T | undefined, offerActive: boolean): T | undefined {
  return offerActive && state && !state.interruption && !state.job ? undefined : state;
}

const routingBlockedLabels: Record<string, string> = {
  quota_logout: "额度用尽已下线",
  paused: "已暂停分配",
  plus: "Plus 已停用",
  reauth: "需重新登录，不接新会话",
  quota_exhausted: "额度已用尽，不接新会话"
};

export function routingBlockedLabel(account: Pick<CodexAccountPoolAccount, "routingBlockedReason">, fallback: string): string {
  return (account.routingBlockedReason && routingBlockedLabels[account.routingBlockedReason]) || fallback;
}

/** What "换号继续" carries through the branch dialog. */
export interface SwitchAccountContinuation {
  /** The turn still waiting for upstream capacity; stopped once the branch exists. */
  stuckTurnId: string;
  /** Preselected destination account, when another usable one is known. */
  accountId: string | null;
  /** The stuck turn's prompt, restored into the composer of the branch. */
  prompt: string;
}

/** The upstream retry is the OpenAI "model at capacity" one, where another account may get through.
 *  Not while the pool's fast retry is still trying on this account: it continues within seconds. */
export function isUpstreamCapacityRetry(progress?: TurnProgress): boolean {
  return progress?.state === "upstream_retry" && !progress.fastRetry && /容量不足|at capacity/i.test(progress.message ?? "");
}

/**
 * A different account to continue on: same accounts the branch dialog lists, not
 * the conversation's current one, not degraded and not known to be exhausted.
 * Accounts with allowance left come first (healthiest, most remaining, least busy).
 */
export function pickAlternateAccount(pool: CodexAccountPool | null | undefined, currentAccountId: string | null | undefined): CodexAccountPoolAccount | null {
  const rated = (pool?.accounts ?? [])
    .filter((account) => account.kind !== "api-provider" && !account.routingBlocked && account.id !== currentAccountId && account.health !== "degraded")
    .map((account) => {
      const limits = account.quota?.rateLimits;
      const remaining = codexRemainingPercent(limits);
      const allowance = codexHasAllowance(limits) ? 2 : remaining < 0 && !codexHasCredits(limits) ? 1 : 0;
      return { account, remaining, allowance };
    })
    .filter((entry) => entry.allowance > 0);
  rated.sort((left, right) => right.allowance - left.allowance
    || Number(right.account.health === "ready") - Number(left.account.health === "ready")
    || right.remaining - left.remaining
    || left.account.activeRequests - right.account.activeRequests
    || left.account.id.localeCompare(right.account.id, "en", { numeric: true }));
  return rated[0]?.account ?? null;
}

function turnIsTerminal(turn: Pick<Turn, "status" | "completedAt">): boolean {
  if (turn.completedAt) return true;
  const status = String(turn.status ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return ["completed", "succeeded", "failed", "interrupted", "cancelled", "canceled", "aborted"].some((value) => status.includes(value));
}

/** The finished turn right before the stuck one: the branch keeps history up to it. */
export function switchAccountBranchTurnId(turns: ReadonlyArray<Pick<Turn, "id" | "status" | "completedAt">>, stuckTurnId: string): string | null {
  const index = turns.findIndex((turn) => turn.id === stuckTurnId);
  const before = index >= 0 ? turns.slice(0, index) : turns;
  for (let position = before.length - 1; position >= 0; position -= 1) {
    if (before[position].id !== stuckTurnId && turnIsTerminal(before[position])) return before[position].id;
  }
  return null;
}
