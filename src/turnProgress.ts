export interface TurnProgress {
  threadId: string;
  turnId: string;
  state: string;
  silentForMs: number;
  /** Server-written explanation (e.g. upstream "model at capacity" retry); shown verbatim. */
  message?: string;
  /** Set while the pool's capacity fast retry handles the turn (attempt n of max); absent once it
   *  gave up and Codex's own long retry is back. */
  fastRetry?: { attempt: number; maxAttempts: number };
  /** Watchdog phase ("running", "tool_running", waiting_*); "中断并继续" is not offered while a tool runs. */
  phase?: string;
}

function readFastRetry(value: unknown): TurnProgress["fastRetry"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { attempt, maxAttempts } = value as Record<string, unknown>;
  return Number.isInteger(attempt) && Number.isInteger(maxAttempts) && (attempt as number) > 0 && (maxAttempts as number) >= (attempt as number)
    ? { attempt: attempt as number, maxAttempts: maxAttempts as number } : undefined;
}

export function readTurnProgress(value: unknown): TurnProgress | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.threadId !== "string" || typeof row.turnId !== "string" || typeof row.state !== "string") return null;
  const fastRetry = readFastRetry(row.fastRetry);
  return { threadId: row.threadId, turnId: row.turnId, state: row.state, silentForMs: typeof row.silentForMs === "number" && Number.isFinite(row.silentForMs) ? Math.max(0, row.silentForMs) : 0,
    ...(typeof row.message === "string" && row.message.trim() ? { message: row.message.trim().slice(0, 400) } : {}),
    ...(typeof row.phase === "string" && row.phase ? { phase: row.phase.slice(0, 40) } : {}),
    ...(fastRetry ? { fastRetry } : {}) };
}

/** Upstream/model-service warnings belong in the thread notice banner, not the composer. */
export function isWarningProgress(progress: TurnProgress | undefined): boolean {
  return progress?.state === "upstream_retry" || progress?.state === "stream_retrying";
}

export function turnProgressText(progress: TurnProgress | undefined): string {
  if (!progress) return "";
  if (progress.message) return progress.message;
  if (progress.state === "stream_retrying") return "模型连接中断，正在自动重试；已完成的工具操作会保留。";
  if (progress.state === "waiting_approval") return "正在等待操作批准。";
  if (progress.state === "waiting_user_input") return "正在等待你回答问题，回答后会继续。";
  if (progress.state === "waiting_subagents") return "正在等待子代理状态更新，可在右栏查看各任务进展。";
  const minutes = Math.max(2, Math.floor(progress.silentForMs / 60_000));
  return `已约 ${minutes} 分钟没有新输出，正在核对运行状态。`;
}

export function updateTurnProgress(current: Record<string, TurnProgress>, userId: string, progress: TurnProgress, activeTurnId?: string): Record<string, TurnProgress> {
  if (activeTurnId && activeTurnId !== progress.turnId) return current;
  const key = `${userId}:${progress.threadId}`;
  if (["active", "completed", "failed", "interrupted"].includes(progress.state)) {
    if (current[key]?.turnId !== progress.turnId) return current;
    const next = { ...current };
    delete next[key];
    return next;
  }
  return { ...current, [key]: progress };
}
