import { codexHasAllowance, codexHasCredits, codexRemainingPercent } from "../shared/codexAllowance";
import type { CodexAccountPool, CodexAccountPoolAccount, Turn } from "./types";
import type { TurnProgress } from "./turnProgress";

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
