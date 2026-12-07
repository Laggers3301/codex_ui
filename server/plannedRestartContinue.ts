import fs from "node:fs/promises";
import path from "node:path";
import { serverConfig } from "./config.js";
import type { TurnRecoveryState } from "./turnRetry.js";

/**
 * A planned deploy restart writes this file just before stopping the backend, listing the
 * threads whose turns were still running. On start the backend continues each of them once,
 * exactly as if its owner had pressed "沿用任务继续": runTurnRecovery first inspects the last
 * turn and refuses when a tool call's outcome is unknown, so those threads keep their banner
 * for the owner to review. The file is consumed when read and ignored once expired.
 */
export const plannedRestartFileName = "planned-restart-continue.json";

export interface PlannedRestartTarget { threadId: string; userId: string; turnId: string; errorAt: string }
export interface PlannedRestartOutcome { threadId: string; outcome: string; detail?: string }

/** Owner decisions and state changes are final; anything else (runtime still starting) is retried. */
const finalCodes = new Set(["recovery_not_ready", "recovery_unavailable", "recovery_changed", "recovery_busy", "tracked_quota_exceeded", "tracked_quota_blocked"]);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function continueAfterPlannedRestart(options: {
  store: {
    getTurnRecoveryState(threadId: string): TurnRecoveryState | null | undefined;
    getThreadOwner(threadId: string): { userId: string } | null | undefined;
  };
  run: (target: PlannedRestartTarget) => Promise<unknown>;
  dataDir?: string;
  now?: () => number;
  delayMs?: number;
  attempts?: number;
  retryDelayMs?: number;
  log?: (event: Record<string, unknown>) => void;
}): Promise<PlannedRestartOutcome[]> {
  const file = path.join(options.dataDir ?? serverConfig.dataDir, plannedRestartFileName);
  let raw: string;
  try { raw = await fs.readFile(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  await fs.unlink(file).catch(() => undefined);
  const log = options.log ?? (() => undefined);
  let request: { threadIds?: unknown; expiresAt?: unknown };
  try { request = JSON.parse(raw); } catch { log({ event: "invalid_file" }); return []; }
  const threadIds = Array.isArray(request.threadIds) ? [...new Set(request.threadIds.filter((id): id is string => typeof id === "string" && !!id))] : [];
  if (typeof request.expiresAt !== "number" || request.expiresAt < (options.now ?? Date.now)()) { log({ event: "expired", threads: threadIds.length }); return []; }
  if (!threadIds.length) return [];
  await sleep(options.delayMs ?? 20_000);
  const outcomes: PlannedRestartOutcome[] = [];
  for (const threadId of threadIds) {
    const state = options.store.getTurnRecoveryState(threadId);
    const owner = options.store.getThreadOwner(threadId)?.userId;
    let result: PlannedRestartOutcome;
    if (!state?.interruption || state.error?.code !== "backend_restarted" || !state.error.at) result = { threadId, outcome: "not_interrupted" };
    else if (!owner) result = { threadId, outcome: "no_owner" };
    else {
      const target = { threadId, userId: owner, turnId: state.interruption.turnId, errorAt: state.error.at };
      result = { threadId, outcome: "failed" };
      for (let attempt = 1; attempt <= (options.attempts ?? 4); attempt++) {
        try { await options.run(target); result = { threadId, outcome: "continued" }; break; }
        catch (error) {
          const code = (error as { code?: unknown }).code;
          result = { threadId, outcome: typeof code === "string" ? code : "failed", detail: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) };
          if (typeof code === "string" && finalCodes.has(code)) break;
          if (attempt < (options.attempts ?? 4)) await sleep(options.retryDelayMs ?? 15_000);
        }
      }
    }
    log({ event: "thread", ...result });
    outcomes.push(result);
  }
  return outcomes;
}
