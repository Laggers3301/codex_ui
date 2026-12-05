/** Side effects for turns that end abnormally:
 *  - watchdog auto-interrupts and final upstream failures are recorded for the admin diagnostics view;
 *  - the conversation owner gets one Web Push notification whose title names the cause.
 *  Push goes through sendUserPush, so it reaches only devices on which the user enabled task
 *  notifications and honours each device's preview setting. One notification per turn. */
import { AppError } from "./appErrors.js";
import type { ProjectStore } from "./db.js";
import { diagnostics, type DiagnosticsRecorder } from "./diagnosticsRecorder.js";
import { sendUserPush } from "./webPush.js";

export interface AutoInterruptDetail {
  userId: string; accountId: string | null; threadId: string; turnId: string;
  silentForMs: number; phase: string; lastProgressMethod?: string | null; compactError?: string; upstreamRetry?: string;
}
export interface FailedTurn { userId: string; accountId: string | null; threadId: string; turnId: string }
interface AlertOptions { recorder?: DiagnosticsRecorder; now?: number }

const AUTO_INTERRUPT_TITLES: Record<string, string> = {
  upstream_capacity: "上游容量不足，已自动中断",
  compact_failed: "上下文压缩失败，已自动中断",
  stalled_turn: "长时间无进展，已自动中断"
};

/** Failure codes (AppError.from / watchdog codes) that come from the model service rather than the session. */
const CAPACITY_FAILURE = { title: "上游容量不足，本轮失败", body: "OpenAI 返回模型容量不足，自动重试后仍未成功。可稍后输入“继续”，或切换到其他模型。" };
const RATE_FAILURE = { title: "上游限流，本轮失败", body: "上游限制了请求频率或并发，自动重试后仍未成功。请稍后输入“继续”。" };
const UPSTREAM_FAILURES: Record<string, { title: string; body: string }> = {
  model_overloaded: CAPACITY_FAILURE,
  upstream_capacity: CAPACITY_FAILURE,
  stream_disconnected: { title: "上游连接中断，本轮失败", body: "与模型服务的连接中断，自动重试后仍未恢复。点开会话输入“继续”。" },
  rate_limited: RATE_FAILURE,
  upstream_http_429: RATE_FAILURE,
  quota_or_rate_limit: { title: "上游额度或频率受限，本轮失败", body: "服务额度或请求频率受限。点开会话查看错误详情。" },
  quota_exceeded: { title: "账号额度已用尽，本轮失败", body: "当前账号额度已用尽或达到套餐上限。请等待额度重置，或切换账号/模型。" },
  request_timeout: { title: "上游请求超时，本轮失败", body: "模型服务请求超时。点开会话查看详情后继续。" },
  compact_failed: { title: "上下文压缩失败，本轮失败", body: "上下文压缩失败，本轮已停止。点开会话查看原因后继续。" }
};

const notifiedTurns = new Set<string>();
/** Same bounded first-wins dedupe as question notifications; keyed by owner, thread and turn. */
function claimTurn(userId: string, threadId: string, turnId: string): boolean {
  const key = JSON.stringify([userId, threadId, turnId]);
  if (notifiedTurns.has(key)) return false;
  notifiedTurns.add(key);
  if (notifiedTurns.size > 2048) notifiedTurns.delete(notifiedTurns.values().next().value!);
  return true;
}

/** Test helper. */
export function resetTurnFailureAlertsForTest(): void { notifiedTurns.clear(); }

export function classifyUpstreamFailure(error: unknown): { code: string; title: string; body: string } | null {
  if (error === undefined || error === null) return null;
  const code = AppError.from(error).code;
  const failure = UPSTREAM_FAILURES[code];
  return failure ? { code, ...failure } : null;
}

function push(store: ProjectStore, userId: string, threadId: string, title: string, body: string): void {
  void sendUserPush(store, userId, { type: "failed", threadId, projectId: store.getThreadOwner(threadId)?.projectId, title, body })
    .catch(error => console.warn("Failure push failed", error));
}

function minutes(ms: number): number { return Math.max(1, Math.round(ms / 60_000)); }

export function reportAutoInterrupt(store: ProjectStore, detail: AutoInterruptDetail, error: AppError, options: AlertOptions = {}): void {
  try {
    (options.recorder ?? diagnostics).recordAutoInterrupt({
      at: options.now ?? Date.now(), userId: detail.userId, accountId: detail.accountId, threadId: detail.threadId, turnId: detail.turnId,
      code: error.code, silentForMs: detail.silentForMs, phase: detail.phase, lastProgressMethod: detail.lastProgressMethod ?? null,
      upstreamRetry: detail.upstreamRetry, compactError: detail.compactError?.slice(0, 200)
    });
    if (!claimTurn(detail.userId, detail.threadId, detail.turnId)) return;
    const title = AUTO_INTERRUPT_TITLES[error.code] ?? "本轮已自动中断";
    const body = error.code === "upstream_capacity"
      ? `OpenAI 持续返回容量不足，已等待约 ${minutes(detail.silentForMs)} 分钟。可稍后输入“继续”，或切换到其他模型。`
      : error.code === "compact_failed"
        ? "上下文压缩多次失败，本轮已停止。点开会话查看原因后再继续。"
        : `本轮约 ${minutes(detail.silentForMs)} 分钟没有任何进展，已停止。点开会话输入“继续”或重新发送。`;
    push(store, detail.userId, detail.threadId, title, body);
  } catch (caught) {
    // Diagnostics and notifications must never disturb the watchdog itself.
    console.warn("[turn.failure_alert.error]", caught instanceof Error ? caught.message : String(caught));
  }
}

/** Called when a turn completes with an error. Notifies only final upstream failures: nothing while an
 *  automatic retry is still scheduled, and nothing again for a turn already reported (e.g. auto-interrupted). */
export function reportTurnFailure(store: ProjectStore, turn: FailedTurn, error: unknown, retryPending: boolean, options: AlertOptions = {}): void {
  try {
    const failure = classifyUpstreamFailure(error);
    if (!failure || retryPending) return;
    if (!claimTurn(turn.userId, turn.threadId, turn.turnId)) return;
    (options.recorder ?? diagnostics).recordTurnFailure({ at: options.now ?? Date.now(), ...turn, code: failure.code, title: failure.title });
    push(store, turn.userId, turn.threadId, failure.title, failure.body);
  } catch (caught) {
    console.warn("[turn.failure_alert.error]", caught instanceof Error ? caught.message : String(caught));
  }
}
