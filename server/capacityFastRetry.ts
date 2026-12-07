/** Capacity fast retry.
 *
 * When OpenAI answers a Codex sampling request with "Selected model is at capacity", Codex
 * waits for the server's "try again in N s" (about 5–6 minutes, up to 5 times) and the whole
 * turn hangs. On the affected accounts each request is turned away independently of the one
 * before (2026-12-07 controlled run: about 45% on every Pro account and model, the same after a
 * rejection as after a success, steady over hours; 0% on a free account through the same exit),
 * so the wait buys nothing and an immediate retry gets through about half the time.
 *
 * This controller reads the retry records UpstreamRetryMonitor takes from codex's log
 * database. For an "at capacity" retry with a long wait on a thread's running turn it
 * interrupts that turn after a short delay (3–5 s for attempts 1–8, plus a little jitter) and,
 * once Codex reports the turn ended, starts a new turn on the same thread with the same model,
 * effort, permissions and working directory. The retries stay on the conversation's account:
 * every Pro account is turned away at the same rate, so a move gains nothing and costs the whole
 * prompt cache and a rollout copy. CODEX_WEB_CAPACITY_FAILOVER=1 turns the old account switch
 * back on (the CAPACITY_FAILOVER_AFTER_ATTEMPT-th retry moves the thread, or an earlier one when
 * capacityEvidence.ts shows that this account keeps failing the model while another gets
 * through). Accounts that cannot serve at all (banned, token revoked, quota used up) are routed
 * around elsewhere and are not affected by this switch.
 * Its only input is a hidden <codex_internal_retry> note asking the model to pick
 * up where it stopped: the user's original input is already in the thread history and is
 * never sent again.
 *
 * The interrupt is the pool's own. socket.ts asks `turnCompleted` before its usual
 * interrupted-turn handling, so it is not recorded as a user stop, raises no auto-interrupt
 * alert or push, and opens no interruption recovery card. The user stopping the turn, a new
 * user message, the turn finishing, another recovery on the thread or the attempt limit all
 * leave Codex's own retry in place, as before this existed.
 *
 * A remote context compaction that hits "at capacity" is handled the same way, with its own
 * budget of attempts: Codex waits about 5.5 minutes before retrying a failed compaction, and the
 * continuation turn compacts again before its first request (Codex's pre-sampling compaction),
 * so the hand-over amounts to retrying the compaction at once.
 *
 * CODEX_WEB_CAPACITY_FAST_RETRY=0 turns it off. State is in memory only: a backend restart
 * falls back to the retry queue's restart handling.
 *
 * Stall continuation uses the same hand-over for a turn that made no progress at all: the
 * watchdog's no-progress limit (socket.ts maybeAutoInterrupt) or the user's “中断并继续” calls
 * `stallContinue`, which interrupts at once and continues with a hidden note that says why. The
 * watchdog does so at most STALL_CONTINUE_MAX_ATTEMPTS times per user turn (counting the user's
 * own presses); CODEX_WEB_STALL_AUTO_CONTINUE=0 turns the automatic one off and the watchdog
 * falls back to stopping the turn and asking for “继续”. */
import { AppError } from "./appErrors.js";
import { CapacityEvidence } from "./capacityEvidence.js";
import { lastRequestUsage, type CapacityRetryLogRecord } from "./capacityRetryLog.js";
import type { ProjectStore } from "./db.js";
import { diagnostics, type DiagnosticsRecorder, type FastRetryEvent, type FastRetryOutcome } from "./diagnosticsRecorder.js";
import type { TurnRecoveryState } from "./turnRetry.js";
import type { WatchdogTurn } from "./turnWatchdog.js";
import type { UpstreamRetry } from "./upstreamRetries.js";

/** With about 45% of requests turned away independently, 8 attempts leave about 0.2% of turns to Codex's own wait. */
export const FAST_RETRY_MAX_ATTEMPTS = 8;
/** Delay before the n-th fast retry, counted from the moment its retry record was seen.
 *  Short and flat: a rejection says nothing about the next request, so backing off buys nothing. */
export const FAST_RETRY_DELAYS_MS: readonly number[] = [3_000, 3_000, 4_000, 4_000, 5_000, 5_000, 5_000, 5_000];
/** The pool only steps in when Codex itself would wait at least this long. */
export const FAST_RETRY_MIN_SERVER_DELAY_MS = 60_000;
/** Codex logs no delay for a failed remote compaction; it waits about 5.5 minutes (observed 333–342 s). */
export const COMPACT_SERVER_DELAY_MS = 330_000;
const CAPACITY = /at capacity/i;
/** Turns waiting on an approval, a question or sub-agents are left alone. */
const WAITING_PHASES = new Set(["waiting_approval", "waiting_user_input", "waiting_subagents"]);

export function capacityFastRetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_WEB_CAPACITY_FAST_RETRY?.trim() !== "0";
}

/** Only with CODEX_WEB_CAPACITY_FAILOVER=1: the fast retry that moves the thread to another account
 *  when every earlier one failed on its own account (attempts 1–3 stay, the 4th switches). Earlier
 *  switches need account evidence (capacityEvidence.ts) and are considered from the 2nd attempt on. */
export const CAPACITY_FAILOVER_AFTER_ATTEMPT = 4;
export const CAPACITY_EVIDENCE_FROM_ATTEMPT = 2;
/** A conversation never moves back to an account it left within this window (persisted, so a restart keeps it). */
export const CAPACITY_FAILOVER_NO_RETURN_MS = 6 * 60 * 60_000;
export type CapacityFailoverReason = "consecutive_failures" | "account_evidence";

/** One completed move, as handed to the switch store (db.ts thread_account_switches). */
export interface CapacityAccountSwitch {
  threadId: string; userId: string; at: number;
  /** The turn interrupted on the old account. */
  turnId: string;
  fromAccountId: string; toAccountId: string; reason: CapacityFailoverReason; model: string;
  /** The fast retry that moved it; every earlier one of this stage hit "at capacity" on the old account. */
  attempt: number;
  evidence?: { sourceFailureRate: number; sourceSamples: number; targetFailureRate: number; targetSamples: number };
}

/** Off by default: fast retries never leave the conversation's account. CODEX_WEB_CAPACITY_FAILOVER=1 turns switching on. */
export function capacityFailoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_WEB_CAPACITY_FAILOVER?.trim() === "1";
}

/** Hidden continuation input (internalUserMessage.ts / runtimeUserMessages.ts hide this prefix).
 *  Codex adds its own "<turn_aborted>" note to the history on interrupt, which tells the model the
 *  user stopped on purpose; this says otherwise. */
export const FAST_RETRY_CONTINUATION = "<codex_internal_retry>上一轮在请求模型时遇到上游容量不足（Selected model is at capacity）。"
  + "为免去 Codex 约 5 分钟的自动重试等待，号池中断了那一轮并立即在当前会话重试；这不是用户的中断，用户也没有新的指示。"
  + "请从中断处继续尚未完成的原任务，沿用原始指令、授权范围和当前模型。不要重复已经完成的步骤，也不要重新开始整个任务；"
  + "结果不明的工具先核对状态与输出，确认失败或尚未执行后才重试；如果原任务其实已经完成，直接给出结果。</codex_internal_retry>";

/** Hidden continuation input after a context compaction hit "at capacity" (same hidden prefix). */
export const FAST_RETRY_COMPACT_CONTINUATION = "<codex_internal_retry>上一轮在压缩上下文时遇到上游容量不足（Selected model is at capacity）。"
  + "为免去 Codex 约 5 分钟的自动重试等待，号池中断了那一轮并立即在当前会话重试；这不是用户的中断，用户也没有新的指示。"
  + "请从中断处继续尚未完成的原任务，沿用原始指令、授权范围和当前模型。不要重复已经完成的步骤，也不要重新开始整个任务；"
  + "结果不明的工具先核对状态与输出，确认失败或尚未执行后才重试；如果原任务其实已经完成，直接给出结果。</codex_internal_retry>";

export type CapacityStage = "sampling" | "compact";

export function fastRetryNoticeMessage(attempt: number, maxAttempts: number, stage: CapacityStage = "sampling"): string {
  return stage === "compact"
    ? `上下文压缩遇到上游容量不足，正在快速重试（第 ${attempt}/${maxAttempts} 次）。号池会在当前会话重新压缩并接着执行，已完成的步骤会保留，无需等待约 5 分钟的自动重试。`
    : `上游容量不足，正在快速重试（第 ${attempt}/${maxAttempts} 次）。号池会在当前会话接着执行，已完成的步骤会保留，无需等待约 5 分钟的自动重试。`;
}

/** Automatic stall continuations per user turn (the user's “中断并继续” presses count too). */
export const STALL_CONTINUE_MAX_ATTEMPTS = 2;
export type StallSource = "watchdog" | "user";
/** Why the watchdog continues a turn: no progress at all, or a context compaction that kept failing. */
export type StallCause = "stall" | "compact_failed";

export function stallAutoContinueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_WEB_STALL_AUTO_CONTINUE?.trim() !== "0";
}

const minutesText = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/** Hidden continuation input after a stalled turn was interrupted (same hidden prefix as above). */
export function stallContinuationText(silentForMs: number, source: StallSource, cause: StallCause = "stall"): string {
  return "<codex_internal_retry>"
    + (source === "user"
      ? `上一轮已约 ${minutesText(silentForMs)} 分钟没有新的输出，用户选择了“中断并继续”。`
      : cause === "compact_failed"
        ? "上一轮压缩上下文时多次遇到上游错误，号池自动中断了那一轮并在当前会话继续（会重新压缩）。"
        : `上一轮已约 ${minutesText(silentForMs)} 分钟没有任何进展（模型流或工具可能卡住），号池自动中断了那一轮并在当前会话继续。`)
    + "这不是要求停止任务，用户也没有新的指示。请从中断处继续尚未完成的原任务，沿用原始指令、授权范围和当前模型。"
    + "不要重复已经完成的步骤，也不要重新开始整个任务；中断时仍在运行或结果不明的工具先核对状态与输出（长时间运行的命令可能已部分完成），"
    + "确认失败或尚未执行后才重试，并避免再次无限期等待同一操作；如果原任务其实已经完成，直接给出结果。</codex_internal_retry>";
}

export function stallContinueNoticeMessage(attempt: number, maxAttempts: number, source: StallSource): string {
  return source === "user"
    ? "已中断静默的一轮，正在当前会话继续。已完成的步骤会保留。"
    : `本轮长时间没有进展，号池已自动中断并在当前会话继续（第 ${attempt}/${maxAttempts} 次）。已完成的步骤会保留，无需手动输入“继续”。`;
}

export interface FastRetryNotice { attempt: number; maxAttempts: number; message: string; kind: "capacity" | "stall" }

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** turn/start parameters for the continuation: the thread's last turn template (model, effort,
 *  collaboration mode, cwd, approval policy, context config) with the hidden note as the only input.
 *  The sandbox override is dropped so the loaded thread keeps the policy the interrupted turn ran
 *  with, instead of an older, possibly more permissive template value (same as turnRecovery.ts). */
export function fastRetryContinuationParams(
  store: Pick<ProjectStore, "getThreadOwner" | "getThreadExecutionSettings">,
  threadId: string, userId: string, template: Record<string, unknown> | null, text = FAST_RETRY_CONTINUATION
): Record<string, unknown> {
  const owner = store.getThreadOwner(threadId);
  const execution = store.getThreadExecutionSettings(threadId, userId);
  const model = owner?.modelOverride ?? (typeof template?.model === "string" ? template.model : undefined);
  const effort = owner?.reasoningEffortOverride ?? (typeof template?.effort === "string" ? template.effort : undefined);
  const params: Record<string, unknown> = { ...(template ?? {}), threadId, input: [{ type: "text", text, text_elements: [] }] };
  if (typeof params.cwd !== "string" && owner?.rootPath) params.cwd = owner.rootPath;
  if (model) params.model = model; else delete params.model;
  if (effort) params.effort = effort; else delete params.effort;
  if (execution) params.approvalPolicy = execution.approvalPolicy;
  delete params.sandboxPolicy;
  if (params.collaborationMode) {
    const mode = record(params.collaborationMode);
    params.collaborationMode = { ...mode, settings: { ...record(mode.settings), ...(model ? { model } : {}), ...(effort ? { reasoning_effort: effort } : {}) } };
  }
  return params;
}

/** Progress that shows the model answered: any delta, or an item other than the turn's own user
 *  message. A context compaction starts before its own model call, so only its completion counts. */
export function isModelProgress(message: { method?: string; params?: unknown }): boolean {
  const method = message.method ?? "";
  if (/delta$/i.test(method)) return true;
  const lifecycle = /^item\/(?:.+\/)?(started|completed)$/.exec(method);
  if (!lifecycle) return false;
  const type = record(record(message.params).item).type;
  return type !== "userMessage" && !(type === "contextCompaction" && lifecycle[1] === "started");
}

export interface CapacityFastRetryDeps {
  bridge: { request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> };
  store: Pick<ProjectStore, "getThreadOwner" | "getThreadExecutionSettings"> & { getTurnRecoveryState(threadId: string): TurnRecoveryState | null };
  guards: { activeTurnsByThread: Map<string, string>; startingThreads: Set<string> };
  retries: {
    pending(threadId: string): boolean;
    requestStop(userId: string, threadId: string, turnId: string): void;
    interrupted(userId: string, threadId: string, turnId: string, error?: unknown): void;
  };
  /** The watchdog record of a running turn, null once it ended. */
  findTurn(turnId: string): WatchdogTurn | null;
  /** False for threads to leave alone: Claude runtime, side chats, archived threads. */
  eligibleThread(threadId: string, userId: string): boolean;
  /** True while the pool runs another recovery on the thread (retry queue job, context recovery, plan continuation). */
  otherRecovery(threadId: string, turnId: string): boolean;
  /** The quota/policy gate every pool-started turn passes. */
  beforeStart(userId: string, threadId: string): Promise<void>;
  /** Accounts the thread could move to now (routable, serve the model, allowed for the user), in
   *  the pool's order of preference; never one of `excludedAccountIds`. */
  capacityFailoverCandidates?(input: { threadId: string; userId: string; model: string; excludedAccountIds: ReadonlySet<string> }): string[];
  /** Persisted account switches: the no-return window reads them, every completed move is added. */
  accountSwitches?: { leftSince(threadId: string, since: number): Iterable<string>; record(entry: CapacityAccountSwitch): void };
  /** Resume the same thread on `targetAccountId`; null when that account can no longer take it. */
  capacityFailover?(input: { threadId: string; userId: string; turnId: string; model: string; targetAccountId: string; excludedAccountIds: ReadonlySet<string>; reason: CapacityFailoverReason }): Promise<{ sourceAccountId: string; targetAccountId: string } | null>;
  /** Makes sure the thread is loaded with its saved permissions. */
  prepare(threadId: string, userId: string, template: Record<string, unknown> | null): Promise<void>;
  /** Registers an accepted turn/start like every other start; returns its turn id when the reply has one. */
  accepted(threadId: string, requestId: string, result: unknown): string | null;
  /** The thread is free again without a continuation (queued submissions may start). */
  released(threadId: string, userId: string): void;
  /** Re-sends the progress banner for a running turn. */
  progressChanged(turnId: string): void;
}

export interface CapacityFastRetryOptions {
  enabled?: boolean;
  /** Account switching on top of the fast retry (default: CODEX_WEB_CAPACITY_FAILOVER != 0). */
  failover?: boolean;
  failoverAfterAttempt?: number;
  noReturnMs?: number;
  evidence?: CapacityEvidence;
  /** Automatic stall continuation (watchdog); the user's own “中断并继续” works either way. */
  stallAutoContinue?: boolean;
  stallMaxAttempts?: number;
  maxAttempts?: number;
  delaysMs?: readonly number[];
  minServerDelayMs?: number;
  /** Extra delay added to a step; default random, up to 20% of the step and at most 3 s. */
  jitter?: (stepMs: number) => number;
  /** How long to wait for Codex to report the interrupted turn before the banner falls back. */
  interruptConfirmMs?: number;
  /** How long to wait for the thread to turn idle after the interrupt. */
  idleWaitMs?: number;
  recorder?: DiagnosticsRecorder;
  /** Durable per-retry records (capacityRetryLog.ts); none when absent. */
  retryLog?: { append(record: CapacityRetryLogRecord): void };
  now?: () => number;
  log?: (event: string, detail: Record<string, unknown>) => void;
}

type Phase = "scheduled" | "interrupting" | "starting";
type ActionKind = "capacity" | "stall";
interface Action {
  kind: ActionKind;
  threadId: string; turnId: string; userId: string; accountId: string;
  attempt: number; waitMs: number;
  /** The capacity record that scheduled it; null for a stall continuation. */
  retry: UpstreamRetry | null;
  /** Stall continuation only: who asked, and how long the turn had been silent. */
  source?: StallSource; silentForMs?: number; cause?: StallCause;
  /** Capacity only: which upstream request hit "at capacity". */
  stage?: CapacityStage;
  /** Stall continuation only: the interrupt request failed (the caller falls back to its own handling). */
  onInterruptFailed?: (error: unknown) => void;
  phase: Phase;
  /** turn/start was sent: a turn/started on the thread is the continuation. */
  requestSent: boolean;
  /** Another turn started on the thread before the continuation was sent. */
  preempted: boolean;
  /** Codex has not confirmed the interrupt in time: the banner falls back to Codex's own retry. */
  unconfirmed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  event: FastRetryEvent | null;
  newTurnId?: string;
}
/** One user turn and the continuations derived from it share one attempt budget (one per kind) and at most one account switch. */
interface Chain { userId: string; attempts: number; compactAttempts: number; stallAttempts: number; turnIds: Set<string>; switched: boolean; stopped: boolean; exhaustedLogged: boolean }
interface Continuation { threadId: string; attempt: number; event: FastRetryEvent | null; kind: ActionKind; source?: StallSource; stage?: CapacityStage }
const newChain = (userId: string, turnId: string): Chain =>
  ({ userId, attempts: 0, compactAttempts: 0, stallAttempts: 0, turnIds: new Set([turnId]), switched: false, stopped: false, exhaustedLogged: false });
const stageOf = (retry: UpstreamRetry): CapacityStage => retry.kind === "compact" ? "compact" : "sampling";
const serverDelayOf = (retry: UpstreamRetry): number => retry.delayMs ?? COMPACT_SERVER_DELAY_MS;

const MAX_TRACKED = 2_000;
function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key); map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value!);
}

export class CapacityFastRetry {
  readonly enabled: boolean;
  readonly failover: boolean;
  readonly failoverAfterAttempt: number;
  readonly noReturnMs: number;
  readonly evidence: CapacityEvidence;
  readonly stallAutoContinue: boolean;
  readonly stallMaxAttempts: number;
  readonly maxAttempts: number;
  private readonly delaysMs: readonly number[];
  private readonly minServerDelayMs: number;
  private readonly jitter: (stepMs: number) => number;
  private readonly interruptConfirmMs: number;
  private readonly idleWaitMs: number;
  private readonly recorder: DiagnosticsRecorder;
  private readonly retryLog: { append(record: CapacityRetryLogRecord): void } | null;
  private readonly now: () => number;
  private readonly logEvent: (event: string, detail: Record<string, unknown>) => void;
  /** At most one action per thread. */
  private readonly actions = new Map<string, Action>();
  private readonly chains = new Map<string, Chain>();
  /** Continuation turns that have not shown a model response yet. */
  private readonly continuations = new Map<string, Continuation>();
  /** Turns the pool asked Codex to interrupt and whose end has not been reported (turn id -> thread id). */
  private readonly poolInterrupts = new Map<string, string>();
  /** Turns with steered input Codex may still hold: interrupting would drop it. */
  private readonly steered = new Map<string, true>();
  /** Continuations the user stopped through an earlier turn of their chain. */
  private readonly userStopped = new Map<string, string>();
  /** Capacity continuations whose first finished request's token usage is still to be logged. */
  private readonly firstUsage = new Map<string, { threadId: string; accountId: string; attempt: number; switch: "same" | "switched" }>();
  /** Turns whose next model response counts as a success in the account evidence (turn id -> account). */
  private readonly awaitingResponse = new Map<string, string>();
  private closed = false;

  constructor(private readonly deps: CapacityFastRetryDeps, options: CapacityFastRetryOptions = {}) {
    this.enabled = options.enabled ?? capacityFastRetryEnabled();
    this.failover = options.failover ?? capacityFailoverEnabled();
    this.failoverAfterAttempt = Math.max(CAPACITY_EVIDENCE_FROM_ATTEMPT, options.failoverAfterAttempt ?? CAPACITY_FAILOVER_AFTER_ATTEMPT);
    this.noReturnMs = options.noReturnMs ?? CAPACITY_FAILOVER_NO_RETURN_MS;
    this.stallAutoContinue = options.stallAutoContinue ?? stallAutoContinueEnabled();
    this.stallMaxAttempts = options.stallMaxAttempts ?? STALL_CONTINUE_MAX_ATTEMPTS;
    this.maxAttempts = options.maxAttempts ?? FAST_RETRY_MAX_ATTEMPTS;
    this.delaysMs = options.delaysMs?.length ? options.delaysMs : FAST_RETRY_DELAYS_MS;
    this.minServerDelayMs = options.minServerDelayMs ?? FAST_RETRY_MIN_SERVER_DELAY_MS;
    this.jitter = options.jitter ?? (stepMs => Math.random() * Math.min(stepMs * 0.2, 3_000));
    this.interruptConfirmMs = options.interruptConfirmMs ?? 30_000;
    this.idleWaitMs = options.idleWaitMs ?? 5_000;
    this.recorder = options.recorder ?? diagnostics;
    this.retryLog = options.retryLog ?? null;
    this.now = options.now ?? Date.now;
    this.evidence = options.evidence ?? new CapacityEvidence(this.now);
    this.logEvent = options.log ?? ((event, detail) => console.warn("[turn.capacity_fast_retry]", JSON.stringify({ event, ...detail })));
  }

  close(): void {
    this.closed = true;
    for (const action of this.actions.values()) if (action.timer) clearTimeout(action.timer);
    this.actions.clear();
  }

  /** Banner text for a turn the fast retry is handling (scheduled, interrupting, or a continuation still waiting for the model). */
  notice(turnId: string): FastRetryNotice | null {
    for (const action of this.actions.values()) {
      if (action.turnId === turnId && action.phase !== "starting" && !action.unconfirmed) return this.makeNotice(action.kind, action.attempt, action.source, action.stage);
    }
    const continuation = this.continuations.get(turnId);
    return continuation ? this.makeNotice(continuation.kind, continuation.attempt, continuation.source, continuation.stage) : null;
  }

  /**
   * Interrupt a turn that made no progress and continue it on the same thread with a hidden
   * note (watchdog limit, or the user's “中断并继续”). Returns null once the interrupt is on
   * its way, otherwise why it declined; the caller then keeps its previous behaviour.
   */
  stallContinue(turn: WatchdogTurn, source: StallSource, silentForMs: number, onInterruptFailed?: (error: unknown) => void, cause: StallCause = "stall"): string | null {
    if (this.closed) return "closed";
    if (source === "watchdog" && !this.stallAutoContinue) return "disabled";
    const { threadId, userId, turnId } = turn;
    if (WAITING_PHASES.has(turn.phase)) return "waiting_phase";
    if (this.deps.guards.activeTurnsByThread.get(threadId) !== turnId) return "not_active_turn";
    if (!this.deps.eligibleThread(threadId, userId)) return "not_codex_thread";
    if (this.deps.store.getTurnRecoveryState(threadId)?.stopRequestedTurnId === turnId) return "user_stopped";
    // Codex may still hold steered input for this turn; an interrupt would drop it.
    if (this.steered.has(turnId)) return "steered_input_pending";
    if (this.deps.guards.startingThreads.has(threadId) || this.deps.retries.pending(threadId) || this.deps.otherRecovery(threadId, turnId)) return "other_recovery";
    const existing = this.actions.get(threadId);
    if (existing && !(existing.kind === "capacity" && existing.phase === "scheduled")) return "already_handling";
    let chain = this.chains.get(threadId);
    if (chain?.stopped && chain.turnIds.has(turnId)) return "user_stopped";
    if (source === "watchdog" && chain?.turnIds.has(turnId) && chain.stallAttempts >= this.stallMaxAttempts) return "exhausted";
    if (existing) this.cancel(existing, "stall_continue", false);
    if (!chain || !chain.turnIds.has(turnId)) {
      chain = newChain(userId, turnId);
      remember(this.chains, threadId, chain);
    }
    chain.stallAttempts += 1;
    const action: Action = { kind: "stall", threadId, turnId, userId, accountId: turn.accountId, attempt: chain.stallAttempts, waitMs: 0, retry: null,
      source, silentForMs, cause, onInterruptFailed, phase: "interrupting", requestSent: false, preempted: false, unconfirmed: false, timer: null, event: null };
    this.actions.set(threadId, action);
    remember(this.poolInterrupts, turnId, threadId);
    this.log("stall_interrupt", { ...this.ids(action), source, silentForMs, cause });
    this.deps.progressChanged(turnId);
    void this.interrupt(action);
    return null;
  }

  /** The pool interrupted this turn and the user has not asked to stop it. */
  poolInterrupted(threadId: string, turnId: string): boolean {
    return this.poolInterrupts.get(turnId) === threadId && !this.chains.get(threadId)?.stopped
      && this.deps.store.getTurnRecoveryState(threadId)?.stopRequestedTurnId !== turnId;
  }

  /** Called for every retry record the monitor reads. */
  onUpstreamRetry(retry: UpstreamRetry): void {
    if (this.closed) return;
    if (this.continuations.has(retry.turnId) && CAPACITY.test(retry.reason)) this.settle(retry.turnId, "capacity_again");
    if (!this.enabled) return;
    const turn = this.deps.findTurn(retry.turnId);
    this.noteCapacity(retry, turn);
    const skip = this.skipReason(retry, turn);
    if (skip) {
      if (skip === "exhausted") {
        const chain = this.chains.get(turn!.threadId)!;
        if (!chain.exhaustedLogged) { chain.exhaustedLogged = true; this.log("exhausted", { threadId: turn!.threadId, turnId: retry.turnId, accountId: retry.accountId, attempts: chain.attempts }); }
      } else if (skip !== "not_capacity" && skip !== "short_wait") {
        this.log("skipped", { reason: skip, turnId: retry.turnId, accountId: retry.accountId, threadId: turn?.threadId, retries: retry.retries, serverDelayMs: retry.delayMs });
      }
      return;
    }
    const { threadId, userId, turnId } = turn!;
    let chain = this.chains.get(threadId);
    if (!chain || !chain.turnIds.has(turnId)) {
      chain = newChain(userId, turnId);
      remember(this.chains, threadId, chain);
    }
    const stage = stageOf(retry);
    const attempt = (stage === "compact" ? chain.compactAttempts : chain.attempts) + 1;
    const step = this.delaysMs[Math.min(attempt, this.delaysMs.length) - 1];
    const waitMs = Math.max(0, Math.round(step + this.jitter(step)));
    const action: Action = { kind: "capacity", stage, threadId, turnId, userId, accountId: retry.accountId, attempt, waitMs, retry, phase: "scheduled",
      requestSent: false, preempted: false, unconfirmed: false, timer: null, event: null };
    action.timer = setTimeout(() => void this.fire(action), waitMs);
    action.timer.unref?.();
    this.actions.set(threadId, action);
    this.log("scheduled", { ...this.ids(action), stage, waitMs, serverDelayMs: retry.delayMs, codexRetry: `${retry.retries}/${retry.maxRetries}` });
  }

  /** Every turn/started. A turn the pool did not start is a new user turn: the attempt count starts over. */
  turnStarted(threadId: string, turnId: string): void {
    if (this.enabled && this.failover) {
      const turn = this.deps.findTurn(turnId);
      if (turn) remember(this.awaitingResponse, turnId, turn.accountId);
    }
    const action = this.actions.get(threadId);
    const chain = this.chains.get(threadId);
    if (action?.phase === "starting") {
      if (action.requestSent) { this.adopt(action, turnId); return; }
      // Something else continued the thread right after the pool's interrupt (a goal
      // continuation, a queued submission): it keeps the chain's attempt budget, so the
      // interrupt cannot turn into an endless 3-second loop.
      action.preempted = true;
      chain?.turnIds.add(turnId);
      return;
    }
    if (chain && !chain.turnIds.has(turnId)) this.chains.delete(threadId);
    // The start reply may arrive before turn/started: the banner needs the running turn.
    if (this.continuations.has(turnId)) this.deps.progressChanged(turnId);
  }

  /** Every meaningful progress notification. Returns true when a continuation just got its first
   *  model response (the caller then clears the banner). */
  progress(threadId: string, turnId: string, message: { method?: string; params?: unknown }): boolean {
    if (/^item\/(?:.+\/)?completed$/.test(message.method ?? "") && record(record(message.params).item).type === "userMessage") {
      this.steered.delete(turnId); // Codex took the steered input into the history.
    }
    if (!isModelProgress(message)) return false;
    const answeredAccount = this.awaitingResponse.get(turnId);
    if (answeredAccount !== undefined) {
      this.awaitingResponse.delete(turnId);
      const model = this.modelOf(threadId);
      if (model) this.evidence.success(answeredAccount, model);
    }
    const action = this.actions.get(threadId);
    if (action?.turnId === turnId) {
      // Codex got through on its own before the pool acted, or the interrupt did not take.
      if (action.phase === "scheduled") this.cancel(action, "progressed", false);
      else if (action.phase === "interrupting" && action.unconfirmed) {
        // Codex never confirmed the interrupt and the turn is producing output again.
        this.poolInterrupts.delete(turnId);
        this.finish(action, "interrupt_failed", "turn kept running after the interrupt");
      }
    }
    if (!this.continuations.has(turnId)) return false;
    this.settle(turnId, "connected");
    return true;
  }

  /** Every turn/completed, before the caller's own handling. Returns true when the turn ended because
   *  of the pool's interrupt: the caller then skips the interrupted-turn recovery, alerts and queue
   *  start, and the continuation follows. `external` marks stops the caller made itself (watchdog,
   *  resource pressure, runtime exit). */
  turnCompleted(threadId: string, turnId: string, status: string, external = false): boolean {
    if (this.continuations.has(turnId)) {
      this.settle(turnId, status === "completed" ? "connected" : status === "interrupted" ? (this.poolInterrupts.get(turnId) === threadId ? "capacity_again" : "stopped") : "failed");
    }
    const ours = this.poolInterrupts.get(turnId) === threadId;
    this.poolInterrupts.delete(turnId);
    this.steered.delete(turnId);
    this.awaitingResponse.delete(turnId);
    const stoppedBy = this.userStopped.get(turnId);
    this.userStopped.delete(turnId);
    if (stoppedBy && status === "interrupted") this.deps.retries.requestStop(stoppedBy, threadId, turnId);
    if (status === "completed") this.chains.delete(threadId);
    const action = this.actions.get(threadId);
    if (!action || action.turnId !== turnId || action.phase === "starting") return false;
    if (action.phase === "scheduled") { this.cancel(action, "turn_ended", false); return false; }
    const chainStopped = Boolean(this.chains.get(threadId)?.stopped);
    const userStop = chainStopped || this.deps.store.getTurnRecoveryState(threadId)?.stopRequestedTurnId === turnId;
    // The pool's interrupt may land before the stop handler records the user's request.
    if (chainStopped && status === "interrupted") this.deps.retries.requestStop(action.userId, threadId, turnId);
    if (!ours || status !== "interrupted" || external || userStop) {
      this.finish(action, status === "completed" ? "turn_completed" : userStop ? "stopped" : "preempted", `turn ended: ${status}`);
      return false;
    }
    if (action.timer) clearTimeout(action.timer);
    action.timer = null;
    action.phase = "starting";
    // Holds the thread so queued submissions do not take it before the continuation.
    this.deps.guards.startingThreads.add(threadId);
    setTimeout(() => void this.launch(action), 0).unref?.();
    return true;
  }

  /** The user pressed stop on `turnId`. */
  userStop(threadId: string, turnId: string): void {
    const chain = this.chains.get(threadId);
    const action = this.actions.get(threadId);
    if (!chain?.turnIds.has(turnId) && action?.turnId !== turnId) return;
    if (chain) chain.stopped = true;
    if (action?.phase === "scheduled") this.cancel(action, "user_stopped", false);
    // "interrupting": the end of the turn takes the normal user-stop path. "starting": launch sees
    // `stopped`. A continuation already running when the user stopped an earlier turn of the chain
    // (their page had not seen it yet) is stopped too.
    const active = this.deps.guards.activeTurnsByThread.get(threadId);
    if (chain && active && active !== turnId && chain.turnIds.has(active)) this.stopContinuation(threadId, chain.userId, active);
  }

  /** The user steered input into `turnId`. Codex may hold it until its next request; an interrupt
   *  would drop it, so this turn is left to Codex's own retry. The attempt count starts over. */
  userInput(threadId: string, turnId: string): void {
    remember(this.steered, turnId, true);
    const action = this.actions.get(threadId);
    if (action?.phase === "scheduled") this.cancel(action, "user_input", true);
    else if (action) this.log("user_input_during_retry", this.ids(action));
    this.chains.delete(threadId);
  }

  private makeNotice(kind: ActionKind, attempt: number, source?: StallSource, stage?: CapacityStage): FastRetryNotice {
    if (kind === "stall") {
      const maxAttempts = Math.max(attempt, this.stallMaxAttempts);
      return { kind, attempt, maxAttempts, message: stallContinueNoticeMessage(attempt, maxAttempts, source ?? "watchdog") };
    }
    return { kind, attempt, maxAttempts: this.maxAttempts, message: fastRetryNoticeMessage(attempt, this.maxAttempts, stage) };
  }

  private skipReason(retry: UpstreamRetry, turn: WatchdogTurn | null): string | null {
    if (!CAPACITY.test(retry.reason)) return "not_capacity";
    // A compaction record carries no delay: Codex always waits minutes before the next compaction attempt.
    if (retry.kind === "sampling" && (retry.delayMs === null || retry.delayMs < this.minServerDelayMs)) return "short_wait";
    if (retry.accountKind === "api-provider") return "not_codex_account";
    if (!turn) return "turn_not_running";
    const { threadId, userId, turnId } = turn;
    if (turn.accountId !== retry.accountId) return "account_mismatch";
    if (WAITING_PHASES.has(turn.phase)) return "waiting_phase";
    if (this.deps.guards.activeTurnsByThread.get(threadId) !== turnId) return "not_active_turn";
    if (!this.deps.eligibleThread(threadId, userId)) return "not_codex_thread";
    // Retry records carry whole-second timestamps.
    if (turn.lastProgressAt > retry.at + 1_000) return "progressed";
    if (this.now() >= retry.at + serverDelayOf(retry) - 10_000) return "wait_almost_over";
    if (this.deps.store.getTurnRecoveryState(threadId)?.stopRequestedTurnId === turnId) return "user_stopped";
    if (this.steered.has(turnId)) return "steered_input_pending";
    if (this.deps.guards.startingThreads.has(threadId) || this.deps.retries.pending(threadId) || this.deps.otherRecovery(threadId, turnId)) return "other_recovery";
    if (this.actions.has(threadId)) return "already_handling";
    const chain = this.chains.get(threadId);
    if (chain?.turnIds.has(turnId)) {
      if (chain.stopped) return "user_stopped";
      if ((stageOf(retry) === "compact" ? chain.compactAttempts : chain.attempts) >= this.maxAttempts) return "exhausted";
    }
    return null;
  }

  private async fire(action: Action): Promise<void> {
    const { threadId, turnId } = action;
    if (this.closed || this.actions.get(threadId) !== action) return;
    action.timer = null;
    const turn = this.deps.findTurn(turnId);
    const chain = this.chains.get(threadId);
    const retry = action.retry!;
    const blocked = !turn ? "turn_ended"
      : this.deps.guards.activeTurnsByThread.get(threadId) !== turnId ? "not_active_turn"
      : WAITING_PHASES.has(turn.phase) ? "waiting_phase"
      : turn.lastProgressAt > retry.at + 1_000 ? "progressed"
      : this.deps.store.getTurnRecoveryState(threadId)?.stopRequestedTurnId === turnId || chain?.stopped ? "user_stopped"
      : this.steered.has(turnId) ? "steered_input_pending"
      : this.deps.guards.startingThreads.has(threadId) || this.deps.retries.pending(threadId) || this.deps.otherRecovery(threadId, turnId) ? "other_recovery"
      : !chain?.turnIds.has(turnId) ? "chain_reset"
      : null;
    if (blocked) { this.cancel(action, blocked, true); return; }
    if (action.stage === "compact") chain!.compactAttempts = action.attempt; else chain!.attempts = action.attempt;
    action.phase = "interrupting";
    const model = this.modelOf(threadId);
    action.event = this.recorder.recordFastRetry({ at: this.now(), accountId: action.accountId, userId: action.userId, threadId, turnId,
      attempt: action.attempt, maxAttempts: this.maxAttempts, waitMs: action.waitMs, serverDelayMs: retry.delayMs, outcome: "pending",
      ...(model ? { model } : {}), stage: action.stage ?? "sampling", switch: "same" });
    remember(this.poolInterrupts, turnId, threadId);
    this.log("interrupt", this.ids(action));
    await this.interrupt(action);
  }

  private async interrupt(action: Action): Promise<void> {
    const { threadId, turnId } = action;
    let failure: unknown = null;
    try { await this.deps.bridge.request("turn/interrupt", { threadId, turnId }, 10_000); }
    catch (error) { failure = error; }
    if (this.actions.get(threadId) !== action || action.phase !== "interrupting") return; // the turn already ended
    if (failure && action.kind === "stall") {
      // Nothing was stopped: hand the stalled turn back to the caller's own handling.
      this.poolInterrupts.delete(turnId);
      this.finish(action, "interrupt_failed", errorText(failure));
      this.deps.progressChanged(turnId);
      try { action.onInterruptFailed?.(failure); } catch (error) { this.log("stall_fallback_failed", { ...this.ids(action), error: errorText(error) }); }
      return;
    }
    if (failure) this.log("interrupt_unconfirmed", { ...this.ids(action), error: errorText(failure) });
    // Keep waiting for the end of the turn (a late "interrupted" still continues), but stop
    // promising a fast retry in the banner if Codex does not confirm soon.
    const fallback = () => {
      if (this.actions.get(threadId) !== action || action.phase !== "interrupting" || action.unconfirmed) return;
      action.unconfirmed = true;
      this.deps.progressChanged(turnId);
    };
    if (failure) fallback();
    else { action.timer = setTimeout(fallback, this.interruptConfirmMs); action.timer.unref?.(); }
  }

  private async launch(action: Action): Promise<void> {
    const { threadId, userId, turnId } = action;
    let outcome: FastRetryOutcome | null = null, failure: unknown = null;
    try {
      outcome = this.launchBlocked(action);
      if (outcome) return;
      await this.deps.beforeStart(userId, threadId);
      await this.waitIdle(threadId);
      const template = this.deps.store.getTurnRecoveryState(threadId)?.template ?? null;
      const chain = this.chains.get(threadId);
      if (action.kind === "capacity" && chain) await this.maybeSwitchAccount(action, chain, template);
      await this.deps.prepare(threadId, userId, template);
      outcome = this.launchBlocked(action);
      if (outcome) return;
      const text = action.kind === "stall" ? stallContinuationText(action.silentForMs ?? 0, action.source ?? "watchdog", action.cause)
        : action.stage === "compact" ? FAST_RETRY_COMPACT_CONTINUATION : FAST_RETRY_CONTINUATION;
      const params = fastRetryContinuationParams(this.deps.store, threadId, userId, template, text);
      action.requestSent = true;
      const result = await this.deps.bridge.request("turn/start", params, 30_000);
      const newTurnId = this.deps.accepted(threadId, `${action.kind === "stall" ? "stall-continue" : "fast-retry"}:${turnId}:${action.attempt}`, result);
      if (newTurnId) this.adopt(action, newTurnId);
      if (!action.newTurnId) this.log("started_without_turn_id", this.ids(action));
    } catch (error) {
      if (!action.newTurnId) { outcome = "start_failed"; failure = error; }
    } finally {
      this.deps.guards.startingThreads.delete(threadId);
      if (this.actions.get(threadId) === action) this.actions.delete(threadId);
      if (outcome) this.abandon(action, outcome, failure);
    }
  }

  /** Account evidence: every "at capacity" record is a failed attempt of that account with the turn's model,
   *  and the turn's next model response counts as a success again. */
  private noteCapacity(retry: UpstreamRetry, turn: WatchdogTurn | null): void {
    if (!this.failover || !turn || !CAPACITY.test(retry.reason) || retry.accountKind === "api-provider") return;
    const model = this.modelOf(turn.threadId);
    if (!model) return;
    this.evidence.failure(retry.accountId, model, retry.at);
    remember(this.awaitingResponse, retry.turnId, retry.accountId);
  }

  private modelOf(threadId: string, template?: Record<string, unknown> | null): string | null {
    const value = this.deps.store.getThreadOwner(threadId)?.modelOverride
      ?? (template === undefined ? this.deps.store.getTurnRecoveryState(threadId)?.template : template)?.model;
    return typeof value === "string" && value ? value : null;
  }

  /** Before a capacity continuation: stay on the account, unless this is the attempt that switches
   *  (CAPACITY_FAILOVER_AFTER_ATTEMPT) or, from the 2nd attempt, the evidence blames this account and
   *  names a clearly better one. At most one move per user turn, never back to an account the thread
   *  left within CAPACITY_FAILOVER_NO_RETURN_MS. A failed move leaves the thread where it was; the
   *  retry goes on there. */
  private async maybeSwitchAccount(action: Action, chain: Chain, template: Record<string, unknown> | null): Promise<void> {
    const { threadId, userId, turnId } = action;
    if (!this.failover || !this.deps.capacityFailover || !this.deps.capacityFailoverCandidates || chain.switched
      || action.attempt < CAPACITY_EVIDENCE_FROM_ATTEMPT) return;
    const model = this.modelOf(threadId, template);
    if (!model) return;
    const forced = action.attempt >= this.failoverAfterAttempt;
    if (!forced && !this.evidence.sourceIsFailing(action.accountId, model)) return;
    const reason: CapacityFailoverReason = forced ? "consecutive_failures" : "account_evidence";
    let candidates: string[];
    let excluded: Set<string>;
    try {
      excluded = new Set([...this.deps.accountSwitches?.leftSince(threadId, this.now() - this.noReturnMs) ?? [], action.accountId]);
      candidates = this.deps.capacityFailoverCandidates({ threadId, userId, model, excludedAccountIds: excluded }).filter(id => !excluded.has(id));
    } catch (error) {
      if (forced && action.event) Object.assign(action.event, { failover: "unavailable", switchReason: reason });
      this.log("account_failover_unavailable", { ...this.ids(action), reason, error: errorText(error) });
      return;
    }
    // Evidence alone moves only to an account that is clearly doing better; the scheduled switch takes
    // such an account too, and otherwise the pool's own first choice.
    const better = this.evidence.betterCandidate(action.accountId, model, candidates);
    if (!forced && !better) return;
    const targetAccountId = better?.accountId ?? candidates[0];
    if (!targetAccountId) {
      if (action.event) Object.assign(action.event, { failover: "unavailable", switchReason: reason });
      this.log("account_failover_unavailable", { ...this.ids(action), reason, model });
      return;
    }
    const evidence = better ? { sourceFailureRate: better.source.failureRate ?? 0, sourceSamples: better.source.samples,
      targetFailureRate: better.target.failureRate ?? 0, targetSamples: better.target.samples } : undefined;
    try {
      const migrated = await this.deps.capacityFailover({ threadId, userId, turnId, model, targetAccountId, excludedAccountIds: excluded, reason });
      if (!migrated) {
        if (action.event) Object.assign(action.event, { failover: "unavailable", switchReason: reason });
        this.log("account_failover_unavailable", { ...this.ids(action), reason, model, targetAccountId });
        return;
      }
      chain.switched = true;
      if (action.event) Object.assign(action.event, { switch: "switched", targetAccountId: migrated.targetAccountId, switchReason: reason });
      action.accountId = migrated.targetAccountId;
      this.log("account_switched", { ...this.ids(action), reason, model, sourceAccountId: migrated.sourceAccountId, targetAccountId: migrated.targetAccountId, ...(evidence ? { evidence } : {}) });
      try {
        this.deps.accountSwitches?.record({ threadId, userId, at: this.now(), turnId, fromAccountId: migrated.sourceAccountId, toAccountId: migrated.targetAccountId,
          reason, model, attempt: action.attempt, ...(evidence ? { evidence } : {}) });
      } catch (error) {
        this.log("account_switch_record_failed", { ...this.ids(action), error: errorText(error) });
      }
    } catch (error) {
      if (action.event) Object.assign(action.event, { failover: "failed", switchReason: reason });
      this.log("account_switch_failed", { ...this.ids(action), reason, model, targetAccountId, error: errorText(error) });
    }
  }

  private launchBlocked(action: Action): FastRetryOutcome | null {
    if (this.closed) return "preempted";
    if (this.chains.get(action.threadId)?.stopped || this.deps.store.getTurnRecoveryState(action.threadId)?.stopRequestedTurnId === action.turnId) return "stopped";
    if (action.preempted || this.deps.guards.activeTurnsByThread.has(action.threadId)) return "preempted";
    return null;
  }

  private async waitIdle(threadId: string): Promise<void> {
    const deadline = this.now() + this.idleWaitMs;
    for (;;) {
      const thread = record(record(await this.deps.bridge.request("thread/read", { threadId, includeTurns: false }, 10_000)).thread);
      const status = typeof thread.status === "string" ? thread.status : record(thread.status).type;
      if (status !== "active" && status !== "running") return;
      if (this.now() >= deadline) throw new Error("会话在中断后仍显示运行中，未发送快速重试。");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  /** The continuation could not be started: Codex already ended the waiting turn, so show what a
   *  normal interrupted turn shows (or the user's own stop) and free the thread. */
  private abandon(action: Action, outcome: FastRetryOutcome, failure: unknown): void {
    const { threadId, userId, turnId } = action;
    this.resolve(action.event, outcome);
    this.log(outcome === "start_failed" ? "start_failed" : "abandoned", { ...this.ids(action), outcome, ...(failure ? { error: errorText(failure) } : {}) });
    if (outcome === "preempted") return; // another turn runs on the thread
    if (outcome === "stopped") {
      this.deps.retries.requestStop(userId, threadId, turnId);
      this.deps.retries.interrupted(userId, threadId, turnId);
    } else if (action.kind === "stall") {
      const cause = AppError.from(failure).toPublic().originalMessage;
      this.deps.retries.interrupted(userId, threadId, turnId, new AppError("stalled_turn",
        `本轮约 ${minutesText(action.silentForMs ?? 0)} 分钟没有任何进展，号池已中断，但未能在当前会话自动继续。请核对上一轮结果后输入“继续”或重新发送。`, cause, false));
    } else {
      const cause = AppError.from(failure).toPublic().originalMessage;
      this.deps.retries.interrupted(userId, threadId, turnId, new AppError("upstream_capacity",
        "上游容量不足：号池已中断等待中的请求，但未能在当前会话自动接上。请核对上一轮结果后继续。", cause, false, "provider"));
    }
    this.deps.released(threadId, userId);
  }

  private adopt(action: Action, newTurnId: string): void {
    if (action.newTurnId) return;
    action.newTurnId = newTurnId;
    const chain = this.chains.get(action.threadId);
    chain?.turnIds.add(newTurnId);
    if (action.event) action.event.newTurnId = newTurnId;
    remember(this.continuations, newTurnId, { threadId: action.threadId, attempt: action.attempt, event: action.event, kind: action.kind, source: action.source, stage: action.stage });
    if (action.kind === "capacity" && this.retryLog) {
      remember(this.firstUsage, newTurnId, { threadId: action.threadId, accountId: action.accountId, attempt: action.attempt, switch: action.event?.switch ?? "same" });
    }
    this.log("continued", { ...this.ids(action), newTurnId });
    this.deps.progressChanged(newTurnId);
    if (chain?.stopped) this.stopContinuation(action.threadId, action.userId, newTurnId);
  }

  private stopContinuation(threadId: string, userId: string, turnId: string): void {
    remember(this.userStopped, turnId, userId);
    this.deps.retries.requestStop(userId, threadId, turnId);
    this.log("stop_continuation", { threadId, turnId });
    void this.deps.bridge.request("turn/interrupt", { threadId, turnId }, 10_000)
      .catch(error => this.log("stop_continuation_failed", { threadId, turnId, error: errorText(error) }));
  }

  private cancel(action: Action, reason: string, refresh: boolean): void {
    if (action.timer) clearTimeout(action.timer);
    action.timer = null;
    if (this.actions.get(action.threadId) === action) this.actions.delete(action.threadId);
    this.log("cancelled", { ...this.ids(action), reason });
    if (refresh) this.deps.progressChanged(action.turnId);
  }

  private finish(action: Action, outcome: FastRetryOutcome, detail: string): void {
    if (action.timer) clearTimeout(action.timer);
    action.timer = null;
    if (this.actions.get(action.threadId) === action) this.actions.delete(action.threadId);
    this.resolve(action.event, outcome);
    this.log("finished", { ...this.ids(action), outcome, detail });
  }

  private settle(turnId: string, outcome: FastRetryOutcome): void {
    const continuation = this.continuations.get(turnId);
    if (!continuation) return;
    this.continuations.delete(turnId);
    this.resolve(continuation.event, outcome);
    this.log("result", { threadId: continuation.threadId, turnId, attempt: continuation.attempt, outcome });
  }

  private resolve(event: FastRetryEvent | null, outcome: FastRetryOutcome): void {
    if (!event || event.outcome !== "pending") return;
    event.outcome = outcome;
    event.resolvedAt = this.now();
    this.retryLog?.append({ type: "fast_retry", at: event.at, resolvedAt: event.resolvedAt, threadId: event.threadId, turnId: event.turnId,
      ...(event.newTurnId ? { newTurnId: event.newTurnId } : {}), userId: event.userId, accountId: event.accountId,
      ...(event.model ? { model: event.model } : {}), ...(event.stage ? { stage: event.stage } : {}), attempt: event.attempt, maxAttempts: event.maxAttempts,
      switch: event.switch ?? "same", ...(event.targetAccountId ? { targetAccountId: event.targetAccountId } : {}),
      ...(event.switchReason ? { switchReason: event.switchReason } : {}), ...(event.failover ? { failover: event.failover } : {}),
      outcome, waitMs: event.waitMs, serverDelayMs: event.serverDelayMs });
  }

  /** Every thread/tokenUsage/updated: the first finished request of a capacity continuation is logged
   *  with its input and cached tokens (the prompt-cache cost of staying vs switching). */
  tokenUsage(turnId: string, params: Record<string, unknown>): void {
    const pending = this.firstUsage.get(turnId);
    if (!pending || !this.retryLog) return;
    const usage = lastRequestUsage(params);
    if (!usage) return;
    this.firstUsage.delete(turnId);
    this.retryLog.append({ type: "first_usage", at: this.now(), threadId: pending.threadId, turnId, accountId: pending.accountId, attempt: pending.attempt, switch: pending.switch, ...usage });
  }

  private ids(action: Action) {
    return { kind: action.kind, ...(action.stage === "compact" ? { stage: "compact" } : {}), userId: action.userId, accountId: action.accountId, threadId: action.threadId, turnId: action.turnId, attempt: action.attempt,
      maxAttempts: action.kind === "stall" ? this.stallMaxAttempts : this.maxAttempts };
  }

  private log(event: string, detail: Record<string, unknown>): void {
    try { this.logEvent(event, detail); } catch { /* logging must not break recovery */ }
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}
