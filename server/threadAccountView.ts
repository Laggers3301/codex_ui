/** Client payloads for "which account does this conversation run on" (thread list, thread detail,
 *  the thread.account WebSocket message). The binding comes from the pool's sticky routing
 *  (AccountPoolBridge.getKnownThreadAccount, the same source as /api/codex/account-pool's
 *  currentThreadAccountId); the history from thread_account_switches. */
import { threadAccountTag, type ThreadAccountSwitch, type ThreadAccountSwitchReason, type ThreadAccountTag } from "../shared/threadAccount.js";
import type { ThreadAccountSwitchRecord } from "./db.js";

export function clientAccountSwitch(record: ThreadAccountSwitchRecord): ThreadAccountSwitch {
  const detail = record.detail;
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const evidence = detail.evidence && typeof detail.evidence === "object" ? detail.evidence as Record<string, unknown> : null;
  const rates = evidence && [evidence.sourceFailureRate, evidence.sourceSamples, evidence.targetFailureRate, evidence.targetSamples].every(value => number(value) !== undefined)
    ? { sourceFailureRate: Number(evidence.sourceFailureRate), sourceSamples: Number(evidence.sourceSamples), targetFailureRate: Number(evidence.targetFailureRate), targetSamples: Number(evidence.targetSamples) }
    : undefined;
  return {
    id: record.id,
    at: record.at,
    turnId: record.turnId,
    reason: (record.reason === "account_evidence" ? "account_evidence" : "consecutive_failures") as ThreadAccountSwitchReason,
    from: threadAccountTag(record.fromAccountId, record.fromLabel),
    to: threadAccountTag(record.toAccountId, record.toLabel),
    ...(number(detail.attempt) !== undefined ? { attempt: number(detail.attempt) } : {}),
    ...(number(detail.failures) !== undefined ? { failures: number(detail.failures) } : {}),
    ...(rates ? { evidence: rates } : {})
  };
}

export interface ThreadAccountLookup {
  /** The account the thread is bound to now (ReClaude threads report the provider); null when unknown. */
  account(threadId: string): ThreadAccountTag | null;
  /** The latest switches of each thread; threads without any are absent. */
  switches(threadIds: readonly string[], perThread: number): Map<string, ThreadAccountSwitch[]>;
}

/** Adds `account` and, when the thread was ever switched, `accountSwitches` to a thread payload. */
export function withThreadAccount<T extends Record<string, unknown>>(thread: T, threadId: string, lookup: ThreadAccountLookup | undefined,
  switches?: ThreadAccountSwitch[]): T & { account?: ThreadAccountTag | null; accountSwitches?: ThreadAccountSwitch[] } {
  if (!lookup) return thread;
  const history = switches ?? lookup.switches([threadId], 50).get(threadId) ?? [];
  return { ...thread, account: lookup.account(threadId), ...(history.length ? { accountSwitches: history } : {}) };
}
