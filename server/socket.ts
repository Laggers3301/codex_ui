import { terminalCommand, terminalSessionsFor, type TerminalSessions } from "./terminalSessions.js";
import { assertRuntimeModel, effectiveRuntimeModel, getClaudeService } from "./claudeService.js";
import { getRuntimeHistoryTransfer } from "./runtimeHistoryTransfer.js";
import { isReclaudeModel } from "../shared/agentRuntime.js";
import { newConversationDefaults } from "../shared/newConversationDefaults.js";
import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { IncomingHttpHeaders } from "node:http";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import type { CodexBridge } from "./codexBridge.js";
import { isAccountPoolBridge } from "./accountPoolBridge.js";
import { authenticatedUserFromHeaders, deletedWebUserIds, isDeletedWebUser } from "./auth.js";
import { DEFAULT_USER_ID, type ProjectStore } from "./db.js";
import { LiveStateStore } from "./liveState.js";
import { isUserInputRequest, validateUserInputResponse } from "./userInput.js";
import { approvalResponse, isApprovalRequest, type ApprovalRequest } from "../shared/approvals.js";
import { questionToolOutput } from "./questionAnswers.js";
import { AppError } from "./appErrors.js";
import { RetryDeferredError, TurnRetryQueue, publicRecovery } from "./turnRetry.js";
import { runTurnRecovery } from "./turnRecovery.js";
import { continueAfterPlannedRestart } from "./plannedRestartContinue.js";
import { notificationIsContextCompaction, RawCompactFilter } from "./rawNotificationFilter.js";
import { journalItem } from "./timelineJournal.js";
import { RequestDeduper } from "./requestDeduper.js";
import { isDisconnectedStreamError, prepareDisconnectedThreadRetry } from "./disconnectedThreadRecovery.js";
import { executionSettingsOverrides, resumeThreadIfUnloaded } from "./scheduledTasks.js";
import { getOwnedThreadGoal, setGoalAndStartIfIdle } from "./goalExecution.js";
import { documentContextInput, documentReferenceFromInput } from "./documentContext.js";
import { mintBrowserMcpConfig, bindBrowserMcpThread, browserMcpForThread } from "./browserRoutes.js";
import type { BrowserService, BrowserState } from "./browserService.js";
import {
  continuationRecoveryPrompt,
  contextRecoveryPrompt,
  nextContextRecoveryAttempt,
  type ContextRecoveryAttempt,
  isContextCompactionItem,
  isGenericContextLossReply,
  isInternalAgentMessageText,
  isPlanOnlyContinuationReply,
  isPotentialGenericContextLossReply
} from "./contextRecovery.js";
import { readContextRecoverySource } from "./contextRecoverySource.js";
import { allowedAccountForUser, assertTrackedUserQuotaAvailable, invalidateTrackedQuotaCacheForUser } from "./routes.js";
import { findThreadJsonlPathById } from "./threadFallback.js";
import { scopedHookTrustConfig } from "./hookTrust.js";
import {
  contextPinDeveloperInstructions,
  contextWindowMeasuredForConfig,
  defaultThreadContextConfig,
  readThreadContextUsage,
  resolveThreadContextConfig,
  threadContextFeatureEnabled,
  threadContextConfigOverrides,
  threadTurnContextConfigOverrides
} from "./threadContext.js";
import type { Project, RpcEnvelope, SocketClientMessage, SocketServerMessage } from "./types.js";
import { sendUserPush } from "./webPush.js";
import { questionNotificationIdentity } from "./pushProtocol.js";
import { parseQuestionTool, readLiveQuestionNotification } from "../shared/questionTool.js";
import { meaningfulTurnProgressMethod, phaseFromProbe, TurnWatchdog, type WatchdogProbeClaim, type WatchdogTurn } from "./turnWatchdog.js";
import { compactFailureMessage, parseCompactFailures } from "./compactErrors.js";
import { UpstreamRetryMonitor, upstreamRetryMessage, parseRetryNotification, RetryNoticeCheck, NOTICE_ASSUMED_DELAY_MS, type RetryMonitorLike, type UpstreamRetry } from "./upstreamRetries.js";
import { CapacityFastRetry, capacityFastRetryEnabled, type CapacityFastRetryOptions } from "./capacityFastRetry.js";
import { migrateThreadForCapacity } from "./capacityFailover.js";
import { capacityCopyCleanupDryRun, capacityCopyCleanupEnabled, scheduleCapacityCopyCleanup } from "./capacityCopyCleanup.js";
import { readPoolAccounts } from "./upstreamHealth.js";
import { CAPACITY_RETRY_LOG_NAME, CapacityRetryLog } from "./capacityRetryLog.js";
import { serverConfig } from "./config.js";
import { clientAccountSwitch } from "./threadAccountView.js";
import { reportAutoInterrupt, reportTurnFailure } from "./turnFailureAlerts.js";
import { LatestTaskQueue } from "./streamBatch.js";
import { requestedServiceTier, requestedTurnServiceTier } from "./serviceTier.js";

/** The speed tier belongs to the conversation: remember what the user chose so every device shows the same one. */
function rememberThreadTier(store: ProjectStore, threadId: string, userId: string, value: unknown) {
  if (value === undefined) return;
  const tier = value === "fast" || value === "ultrafast" ? value : null;
  try { store.setThreadServiceTier(threadId, userId, tier); } catch (error) { console.warn("Saving the thread speed tier failed", error); }
}
import type { LiveAgentMessage } from "./liveState.js";
import { reconcileSideChat, settleClosedSideChat, SideChatError } from "./sideChats.js";
import { forkSideChatContext } from "./sideChatFork.js";
import { SessionTaskRunner } from "./sessionTaskRunner.js";

const commandSchema = z.array(z.string()).min(1);
const threadStartContextConfigSchema = z.object({
  profile: z.enum(["default", "balanced", "long", "maximum", "custom"]),
  contextWindow: z.number().int().nullable().optional(),
  compactTokenLimit: z.number().int().nullable().optional(),
  scope: z.enum(["total", "body_after_prefix"]).nullable().optional()
}).strict();
const contextProbeBytes = 512 * 1024;
const contextPrecompactThreshold = 0.85;
const contextFullThreshold = 0.98;
const userWorkspaceRoot = process.env.CODEX_WEB_USER_WORKSPACE_ROOT ?? "/srv/codex_zerotier_remote/users";
const DEFAULT_COMPACT_TIMEOUT_MS = 600_000;

function compactTimeoutMs(): number {
  const raw = Number(process.env.CODEX_WEB_COMPACT_TIMEOUT_MS ?? DEFAULT_COMPACT_TIMEOUT_MS);
  if (!Number.isFinite(raw)) {
    return DEFAULT_COMPACT_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.trunc(raw), 30_000), 1_800_000);
}

type UserWebSocket = WebSocket & {
  codexUserId?: string;
  agentDeltas?: boolean;
  /** Native WebSocket ping/pong detects half-open browser links without a page refresh. */
  isAlive?: boolean;
};

type SocketRequestGuards = {
  /** Request-id coalescing covers browser/network retries. */
  requestDeduper: RequestDeduper;
  /** A short content fingerprint window covers accidental distinct ids. */
  promptDeduper: RequestDeduper;
  /** A conversation can have only one accepted active generation. */
  activeTurnsByThread: Map<string, string>;
  /** Covers the narrow gap before app-server returns a turn id. */
  startingThreads: Set<string>;
  /** Turns created for a real user task, as opposed to maintenance compaction. */
  recoverableTurnIds: Set<string>;
  disconnectedThreads: Set<string>;
  completedTurnsByThread: Map<string, string>;
  settledTurnIds: Set<string>;
  retries?: TurnRetryQueue;
  /** Capacity fast retry: told about user stops and steered input. */
  fastRetry?: CapacityFastRetry;
};

/** Test seams for attachSocketServer. */
export interface SocketServerHooks {
  /** Replaces the codex log retry monitor. */
  retryMonitor?: (onRetry: (retry: UpstreamRetry) => void) => RetryMonitorLike;
  fastRetry?: CapacityFastRetryOptions;
  /** How long a capacity notice waits for its log record (RetryNoticeCheck). */
  retryNoticeGraceMs?: number;
}

function send(ws: WebSocket, message: SocketServerMessage): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function sendToUser(wss: WebSocketServer, userId: string, message: SocketServerMessage): void {
  const payload = JSON.stringify(message);
  for (const client of wss.clients) {
    const userClient = client as UserWebSocket;
    if (client.readyState === client.OPEN && userClient.codexUserId === userId) {
      client.send(payload);
    }
  }
}

function broadcast(wss: WebSocketServer, message: SocketServerMessage): void {
  const payload = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(payload);
    }
  }
}

/** Old pages receive full snapshots; new pages opt into offset-checked deltas. */
function sendAgentDelta(wss: WebSocketServer, owner: string, item: LiveAgentMessage, delta: string): void {
  const {text, ...metadata}=item;
  let compact:string|undefined,legacy:string|undefined;
  for (const socket of wss.clients) {
    const client=socket as UserWebSocket;
    if (client.readyState!==client.OPEN || client.codexUserId!==owner) continue;
    const payload=client.agentDeltas
      ? compact??=JSON.stringify({type:"live.agent.delta",data:{...metadata,delta,textOffset:text.length-delta.length}})
      : legacy??=JSON.stringify({type:"live.agent",data:item});
    client.send(payload);
  }
}

/** Output chunks replace the live item's output; they are snapshots, not ordered text. */
function isToolOutputDelta(method: string | undefined): boolean {
  return typeof method === "string" && /^item\/(?:[^/]+\/)?outputDelta$/.test(method);
}

function textInput(prompt: string) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function skillNamesFromPrompt(prompt: string): string[] {
  const prefix = prompt.match(/^((?:\$[a-z][a-z0-9:_-]*(?:[ \t]+|\r?\n)?)+)/)?.[0] ?? "";
  return [...prefix.matchAll(/\$([a-z][a-z0-9:_-]*)/g)].map((match) => match[1]);
}

async function promptInput(bridge: CodexBridge, threadId: string, cwd: string, prompt: string, selected: unknown, documentReference?: unknown) {
  const context = documentContextInput(cwd, documentReference);
  if (!Array.isArray(selected) || selected.length === 0) return [...textInput(prompt), ...context];
  const names = [...new Set(selected)].filter((name): name is string => typeof name === "string" && /^[a-zA-Z0-9:_-]{1,120}$/.test(name)).slice(0, 8);
  if (names.length !== selected.length) throw new Error("技能选择无效，请重新选择后发送。");
  const targeted = bridge as CodexBridge & { requestOnThreadAccount?: (threadId: string, method: string, params: unknown) => Promise<unknown> };
  const result = targeted.requestOnThreadAccount
    ? await targeted.requestOnThreadAccount(threadId, "skills/list", { cwds: [cwd], forceReload: false })
    : await bridge.request("skills/list", { cwds: [cwd], forceReload: false });
  const groups = (result as { data?: Array<{ skills?: Array<{ name?: string; path?: string; enabled?: boolean }> }> }).data ?? [];
  const available = new Map(groups.flatMap((group) => group.skills ?? []).filter((skill) => skill.enabled && skill.path).map((skill) => [skill.name, skill.path]));
  const references = names.map((name) => {
    const path = available.get(name);
    if (!path) throw new Error(`技能 ${name} 在当前会话所属账号不可用，请刷新技能列表。`);
    return { type: "skill", name, path };
  });
  // Preserve the compact skill references in native history as well as typed
  // inputs. The UI extracts these into chips; skill instructions stay hidden.
  const prefix = names.map((name) => `$${name}`).join(" ");
  const existing = skillNamesFromPrompt(prompt);
  const historyPrompt = names.every((name) => existing.includes(name)) ? prompt : `${prefix}\n${prompt}`;
  return [...textInput(historyPrompt), ...references, ...context];
}

/**
 * Give a new conversation a useful label without opening another Codex turn.
 * The source question remains untouched; this only creates a compact display
 * name and is also written to the native Codex thread via thread/name/set.
 */
function titleFromFirstPrompt(prompt: string): string {
  const cleaned = prompt
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\[[^\]]+\]\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[#>*\-\d.\s]+/, "")
    .trim();
  const firstClause = (cleaned.split(/[\r\n。！？!?；;]/, 1)[0] ?? cleaned).trim();
  const characters = Array.from(firstClause || cleaned);
  const limit = /[\u4e00-\u9fff]/.test(firstClause) ? 24 : 48;
  const title = characters.slice(0, limit).join("").trim().replace(/[，、,:：\-–—]+$/, "");
  return title || "新对话";
}

function sandboxPolicy(project: Project, mode = project.defaultSandbox) {
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (mode === "read-only") {
    return { type: "readOnly", networkAccess: false };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [project.rootPath],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  };
}

function pickString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function pickBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function pickSandbox(value: unknown, fallback: Project["defaultSandbox"]): Project["defaultSandbox"] {
  if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") {
    return value;
  }
  return fallback;
}

function pickApprovalPolicy(value: unknown, fallback: Project["defaultApprovalPolicy"]): Project["defaultApprovalPolicy"] {
  return value === "never" || value === "on-request" || value === "untrusted" ? value : fallback;
}

function pickReasoningEffort(value: unknown, fallback: Project["defaultReasoningEffort"]): Project["defaultReasoningEffort"] {
  if (value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max" || value === "ultra") {
    return value;
  }
  return fallback;
}

function requestedCollaborationMode(value: unknown, model: string, reasoningEffort: string) {
  if (value === undefined) return undefined;
  if (value !== "plan" && value !== "default") throw new Error("Invalid collaboration mode.");
  // Omitting a mode inherits the thread's previous setting. Turning Plan off
  // must explicitly select Default, including its built-in instructions.
  return { mode: value, settings: { model, reasoning_effort: reasoningEffort, developer_instructions: null } };
}

function sessionUserIdFromHeaders(headers: Record<string, unknown> | IncomingHttpHeaders): string | null {
  const username = authenticatedUserFromHeaders(headers as any);
  if (!username) {
    return null;
  }
  if (username === "auth-disabled") {
    return DEFAULT_USER_ID;
  }
  return username.trim() || DEFAULT_USER_ID;
}

function safeUserWorkspaceSegment(value: string): string {
  const segment = value.normalize("NFC").replace(/[^\w.\-() \u4e00-\u9fff]/g, "_").replace(/^\.+$/, "");
  return segment || "user";
}

function isUserWorkspaceProject(project: Project, userId: string): boolean {
  return project.rootPath === path.join(userWorkspaceRoot, safeUserWorkspaceSegment(userId));
}

function getProjectOrThrow(store: ProjectStore, projectId: unknown, userId: string): Project {
  const id = pickString(projectId);
  const project = store.getProject(id, userId);
  if (!project) {
    throw new Error("Project not found.");
  }
  return project;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * A resumed Codex thread can become permanently non-responsive when its saved
 * context reaches the model window: app-server accepts the turn, then records
 * zero input/output tokens and completes immediately. Read only the JSONL tail
 * to catch that state before accepting another user prompt.
 */
type ThreadContextCapacity = "healthy" | "nearLimit" | "exhausted";

async function threadContextCapacity(threadId: string): Promise<ThreadContextCapacity> {
  const filePath = await findThreadJsonlPathById(threadId);
  if (!filePath) {
    return "healthy";
  }
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    const size = Math.min(stat.size, contextProbeBytes);
    if (!size) {
      return "healthy";
    }
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, Math.max(0, stat.size - size));
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const record = JSON.parse(lines[index] ?? "") as { type?: unknown; payload?: Record<string, unknown> };
        if (record.type === "compacted" || (record.type === "event_msg" && record.payload?.type === "context_compacted")) {
          // A successful compaction is written after the high-water token event;
          // do not repeatedly compact the same already-compacted history.
          return "healthy";
        }
        if (record.type !== "event_msg" || record.payload?.type !== "token_count") {
          continue;
        }
        const info = asRecord(record.payload.info);
        const total = finiteNumber(asRecord(info.last_token_usage).total_tokens);
        const window = finiteNumber(info.model_context_window);
        if (total === null || window === null || window <= 0) {
          return "healthy";
        }
        const usage = total / window;
        if (usage >= contextFullThreshold) {
          return "exhausted";
        }
        return usage >= contextPrecompactThreshold ? "nearLimit" : "healthy";
      } catch {
        // The first line of the tail can be partial; keep scanning valid JSONL.
      }
    }
    return "healthy";
  } catch {
    return "healthy";
  } finally {
    await handle?.close();
  }
}

async function compactThreadAndWait(bridge: CodexBridge, threadId: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let started = false;
    let settled = false;
    let timeout: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timeout) {
        clearTimeout(timeout);
      }
      bridge.off("notification", onNotification);
    };
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onNotification = (event: RpcEnvelope) => {
      if (notificationThreadId(event) !== threadId) {
        return;
      }
      if (event.method === "turn/started") {
        started = true;
      }
      if (started && event.method === "turn/completed") {
        finish();
      }
    };

    bridge.on("notification", onNotification);
    const timeoutMs = compactTimeoutMs();
    timeout = setTimeout(() => finish(new Error("Timed out while compacting the Codex conversation.")), timeoutMs);
    void bridge.request("thread/compact/start", { threadId }, timeoutMs).catch((error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

function notificationThreadId(envelope: RpcEnvelope): string | null {
  const params = asRecord(envelope.params);
  const turn = asRecord(params.turn);
  const thread = asRecord(params.thread);
  return stringOrNull(params.threadId) ?? stringOrNull(turn.threadId) ?? stringOrNull(thread.id) ?? null;
}

function notificationTurnId(envelope: RpcEnvelope): string | null {
  const params = asRecord(envelope.params);
  const turn = asRecord(params.turn);
  return stringOrNull(params.turnId) ?? stringOrNull(turn.id);
}

function notificationAccountId(envelope: RpcEnvelope): string | null {
  return stringOrNull(asRecord(envelope).accountId) ?? stringOrNull(asRecord(envelope.params).accountId);
}

function watchdogProgressData(turn: WatchdogTurn, state: string, probeStatus?: string) {
  return {
    threadId: turn.threadId,
    turnId: turn.turnId,
    state,
    phase: turn.phase,
    lastProgressAt: new Date(turn.lastProgressAt).toISOString(),
    lastProgressMethod: turn.lastProgressMethod,
    silentForMs: Math.max(0, Date.now() - turn.lastProgressAt),
    ...(probeStatus ? { probeStatus } : {}),
    ...(turn.activeFlags.length ? { activeFlags: turn.activeFlags } : {})
  };
}

function watchdogState(turn: WatchdogTurn): string {
  return turn.phase === "waiting_approval" || turn.phase === "waiting_user_input" || turn.phase === "waiting_subagents" ? turn.phase : "no_progress";
}

function pendingRequestPhase(requests: ReturnType<CodexBridge["getPendingServerRequests"]>, threadId: string, turnId: string | null) {
  const pending = requests.filter(request => notificationThreadId(request as RpcEnvelope) === threadId
    && (!turnId || !notificationTurnId(request as RpcEnvelope) || notificationTurnId(request as RpcEnvelope) === turnId));
  if (pending.some(request => isApprovalRequest(request.method))) return "waiting_approval" as const;
  if (pending.some(request => isUserInputRequest(request.method) && asRecord(request.params).isBlocking !== false)) return "waiting_user_input" as const;
  return null;
}

function changesFromTurnDiff(diff: string): Array<{ path: string; kind: string; diff: string }> {
  return diff.split(/(?=^diff --git )/m).filter((block) => block.trim()).map((block) => ({
    path: block.match(/^diff --git a\/.*? b\/(.+)$/m)?.[1]
      ?? block.match(/^\+\+\+ b\/(.+)$/m)?.[1]
      ?? "本轮变更",
    kind: "",
    diff: block
  }));
}

function notificationProcessId(envelope: RpcEnvelope): string | null {
  const params = asRecord(envelope.params);
  return stringOrNull(params.processId);
}

function assertThreadOwnedBy(
  store: ProjectStore,
  threadId: string,
  userId: string,
  projectId?: string,
  allowAnyOwnedProject = false
): void {
  if (!store.userCanAccessThread(threadId, userId, allowAnyOwnedProject ? undefined : projectId)) {
    throw new Error("Thread is not visible for this logged-in user.");
  }
}

function promptFingerprint(scope: string, prompt: string, model: string, effort: string): string {
  // Never retain the prompt itself in the dedupe cache.  The digest only lives
  // briefly in memory and lets separate browser events coalesce safely.
  return createHash("sha256").update(`${scope}\u0000${model}\u0000${effort}\u0000${prompt}`).digest("base64url");
}

function turnIdFromStartResult(value: unknown): string | null {
  const root = asRecord(value);
  const directTurn = asRecord(root.turn);
  return stringOrNull(directTurn.id)
    ?? stringOrNull(asRecord(directTurn.turn).id)
    ?? stringOrNull(asRecord(root.data).turnId)
    ?? stringOrNull(root.turnId);
}

function assertNoActiveTurn(guards: SocketRequestGuards, threadId: string): void {
  if (guards.startingThreads.has(threadId)) {
    throw new Error("This conversation is still starting. Please retry in a moment.");
  }
}

function rememberAcceptedTurn(guards: SocketRequestGuards, threadId: string, requestId: string, result: unknown): void {
  // `turn/started` will replace this placeholder with the canonical turn id.
  // Keeping a placeholder closes the race where a second prompt lands after
  // the RPC response but before the notification reaches this server.
  const turnId = turnIdFromStartResult(result);
  if (turnId && (guards.settledTurnIds.has(turnId) || guards.completedTurnsByThread.get(threadId) === turnId)) return;
  guards.activeTurnsByThread.set(threadId, turnId ?? `pending:${requestId}`);
  if (turnId) { guards.recoverableTurnIds.add(turnId); guards.retries?.started(threadId, turnId); }
}

function runDedupedPrompt<T>(
  guards: SocketRequestGuards,
  userId: string,
  requestId: string,
  scope: string,
  prompt: string,
  model: string,
  effort: string,
  operation: () => Promise<T>
): Promise<T> {
  const fingerprint = promptFingerprint(scope, prompt, model, effort);
  return guards.promptDeduper.run(
    { userId, requestId: `prompt:${fingerprint}` },
    () => guards.requestDeduper.run({ userId, requestId }, operation),
    { serializeKey: scope }
  );
}

export function attachSocketServer(httpServer: HttpServer, bridge: CodexBridge, store: ProjectStore, browserService?: BrowserService, hooks?: SocketServerHooks): WebSocketServer {
  // permessage-deflate: phones pay for every byte. Live updates repeat the same
  // JSON keys, ids and tool input on every delta, so with context takeover a
  // streamed turn shrinks ~10x on the wire (socketMobileTraffic.test.ts). Memory
  // is bounded (~300 KB of zlib state per open socket, created on first send);
  // browsers that do not offer the extension keep receiving plain frames.
  // CODEX_WEB_WS_DEFLATE=0 turns it off (restart only) should a client
  // mishandle compressed frames.
  const wss = new WebSocketServer({ server: httpServer, path: "/ws", perMessageDeflate: process.env.CODEX_WEB_WS_DEFLATE === "0" ? false : { concurrencyLimit: 10 } });
  const communicationChanged = (change: { userId: string; threadIds: string[] }) => sendToUser(wss, change.userId, { type: "communication.changed", data: { threadIds: change.threadIds } });
  store.communication.on("change", communicationChanged);
  wss.on("close", () => store.communication.off("change", communicationChanged));
  const unsubscribeSideChats = store.sideChats.subscribe(change => sendToUser(wss, change.userId, { type: "side.chat", data: change }));
  wss.on("close", unsubscribeSideChats);
  // Canonical native rollouts retain every delta. The UI journal checkpoints
  // snapshots at most every 200ms, plus first content and turn boundaries.
  const streamJournal = new LatestTaskQueue(200, error => console.warn("Stream journal checkpoint failed", error));
  // A chatty command emits one outputDelta per chunk (codex caps it at 10k per
  // call) and each one used to become a full live.tool frame plus a React render
  // on every open page. The live item carries only the newest chunk, so
  // intermediate snapshots are invisible anyway: send the latest one at most
  // every 250 ms. Started/completed updates and turn boundaries flush first, so
  // a stale snapshot can never follow a completed tool or a finished turn.
  const liveToolOutput = new LatestTaskQueue(250, error => console.warn("Live tool update failed", error));
  wss.on("close", () => { streamJournal.flush(); liveToolOutput.flush(); });
  const browserChanged = (event: { userId: string; threadId: string; state: BrowserState }) => {
    sendToUser(wss, event.userId, { type: "browser.state", data: { threadId: event.threadId, projectId: store.getThreadOwner(event.threadId)?.projectId, state: event.state } });
  };
  browserService?.on("changed", browserChanged);
  wss.on("close", () => browserService?.off("changed", browserChanged));
  const liveStates = new Map<string, LiveStateStore>();
  const terminals = terminalSessionsFor(bridge);
  const processOwners = terminals.owners;
  const pendingApprovalOwners = new Map<number | string, string>();
  const pendingApprovalTurns = new Map<number | string, { userId: string; accountId: string | null; threadId: string; turnId: string | null }>();
  const turnOwners = new Map<string, string>();
  const rawCompactFilter = new RawCompactFilter();
  const contextRecoveryByTurn = new Map<string, ContextRecoveryAttempt>();
  const contextRecoveryRetries = new Map<string, number>();
  const planContinuationByTurn = new Map<string, { rootTurnId: string; count: number }>();
  const guards: SocketRequestGuards = {
    requestDeduper: new RequestDeduper({ ttlMs: 30_000, maxEntries: 2_048 }),
    promptDeduper: new RequestDeduper({ ttlMs: 8_000, maxEntries: 2_048 }),
    activeTurnsByThread: new Map(),
    startingThreads: new Set(),
    recoverableTurnIds: new Set(),
    disconnectedThreads: new Set(),
    completedTurnsByThread: new Map(),
    settledTurnIds: new Set()
  };
  const turnWatchdog = new TurnWatchdog();
  const resourceStops = new Map<string, AppError>();
  const notifiedQuestions = new Set<string>();
  const notifyQuestion = (owner: string, threadId: string, itemId: string, preview?: string) => {
    const key = JSON.stringify([owner, threadId, itemId]);
    if (notifiedQuestions.has(key) || store.getQuestionAnswer(threadId, itemId, owner)) return;
    notifiedQuestions.add(key);
    if (notifiedQuestions.size > 2048) notifiedQuestions.delete(notifiedQuestions.values().next().value!);
    void sendUserPush(store, owner, { type: "question", threadId,
      projectId: store.getThreadOwner(threadId)?.projectId,
      title: "Codex 等待你的回答", body: "有一道选择题或输入题，请点开会话作答", preview
    }).catch(error => console.warn("Question push failed", error));
  };
  let socketServerClosed = false;
  const retries = new TurnRetryQueue(store, {
    busy: threadId => guards.activeTurnsByThread.has(threadId) || guards.startingThreads.has(threadId),
    changed: state => sendToUser(wss, state.userId, { type: "turn.recovery", data: publicRecovery(state) }),
    start: async state => {
      if (!state.template || guards.activeTurnsByThread.has(state.threadId)) return null;
      guards.startingThreads.add(state.threadId);
      try {
        let native: { thread?: { status?: { type?: string } } };
        try { native = await bridge.request("thread/read", { threadId: state.threadId, includeTurns: false }, 10_000) as typeof native; }
        catch (error) {
          if (["authentication_failed", "quota_exceeded", "runtime_terminated"].includes(AppError.from(error).code)) throw error;
          throw new RetryDeferredError();
        }
        if (!["idle", "systemError", "notLoaded"].includes(String(native.thread?.status?.type))) throw new RetryDeferredError();
        if (!retries.isCurrent(state)) return null;
        await assertTrackedUserQuotaAvailable(bridge, store, state.userId, state.threadId);
        const execution = store.getThreadExecutionSettings(state.threadId, state.userId);
        await bridge.request("thread/resume", { threadId: state.threadId, excludeTurns: true, cwd: state.template.cwd, model: state.template.model,
          config: state.template.config, sandbox: execution?.sandbox, approvalPolicy: execution?.approvalPolicy }, 30_000);
        if (!retries.isCurrent(state) || guards.activeTurnsByThread.has(state.threadId)) return null;
        const recoveryPrompt = state.error?.code === "stream_disconnected"
          ? "上一轮因模型连接中断而结束。"
          : "上一轮因模型服务暂时受限而结束。";
        const result = await bridge.request("turn/start", { ...state.template, threadId: state.threadId,
          input: state.job?.resumeOriginal ? state.template.input : textInput(`<codex_internal_retry>${recoveryPrompt}请在当前会话继续尚未完成的原任务，沿用原始指令、授权范围和已完成步骤。先核对已有结果，避免重复执行成功的操作；不要重新开始整个任务，也不要更换模型。</codex_internal_retry>`) });
        rememberAcceptedTurn(guards, state.threadId, `retry:${state.job!.id}`, result);
        store.touchThreadOwner(state.threadId);
        return turnIdFromStartResult(result);
      } finally { guards.startingThreads.delete(state.threadId); }
    }
  });
  guards.retries = retries;
  wss.on("close", () => { socketServerClosed = true; retries.close(); });
  // A planned deploy restart lists the turns it interrupted; continue each once, as its owner
  // would with 沿用任务继续 (a thread whose tool results are unknown keeps its banner).
  void continueAfterPlannedRestart({
    store,
    run: ({ threadId, userId, turnId, errorAt }) => {
      const requestId = `planned-restart-${randomUUID()}`;
      return runTurnRecovery({ bridge, store, retries, guards, userId, threadId, turnId, errorAt, historicalError: undefined,
        requestId, action: "continue", toolsReviewed: false,
        beforeContinue: () => assertTrackedUserQuotaAvailable(bridge, store, userId, threadId),
        accepted: value => rememberAcceptedTurn(guards, threadId, requestId, value) });
    },
    log: event => console.warn("[deploy.restart_continue]", JSON.stringify(event))
  }).catch(error => console.warn("[deploy.restart_continue] failed", error));
  const startingQueuedThreads = new Set<string>();
  const startNextQueuedTurn = async (owner: string, threadId: string): Promise<void> => {
    if (socketServerClosed || retries.pending(threadId)) return;
    if (startingQueuedThreads.has(threadId) || guards.activeTurnsByThread.has(threadId) || guards.startingThreads.has(threadId)) return;
    startingQueuedThreads.add(threadId);
    try {
      const queued = await bridge.request("thread/queue/list", { threadId, limit: 1 }) as {
        data?: Array<{ id?: string }>;
      };
      const queuedSubmissionId = queued.data?.[0]?.id;
      if (!queuedSubmissionId || guards.activeTurnsByThread.has(threadId)) return;
      const savedTemplate = store.getTurnRecoveryState(threadId)?.template;
      if (savedTemplate) retries.watch(owner, threadId, savedTemplate);
      await assertTrackedUserQuotaAvailable(bridge, store, owner, threadId);
      const execution = executionSettingsOverrides(store.getThreadExecutionSettings(threadId, owner));
      if (execution) {
        const root = store.getThreadOwner(threadId)?.rootPath;
        if (!root) throw new Error("Queued thread owner was removed.");
        await resumeThreadIfUnloaded(bridge, threadId, root, browserMcpForThread(threadId), execution);
      }
      const result = await bridge.request("thread/queue/start", { threadId, queuedSubmissionId });
      rememberAcceptedTurn(guards, threadId, `queued:${queuedSubmissionId}`, result);
      store.touchThreadOwner(threadId);
      sendToUser(wss, owner, { type: "turn.queue.started", data: { threadId, queuedSubmissionId } });
    } catch (error) {
      console.error("[thread.queue.start.error]", JSON.stringify({ threadId, error: error instanceof Error ? error.message : String(error) }));
    } finally {
      startingQueuedThreads.delete(threadId);
    }
  };
  const steerQueuedSubmission = async (owner: string, threadId: string, expectedTurnId: string, queuedSubmissionId: string) => {
    if (startingQueuedThreads.has(threadId)) throw new Error("排队消息正在启动，请稍后重试。");
    startingQueuedThreads.add(threadId);
    try {
      const queued = await bridge.request("thread/queue/list", { threadId, limit: 100 }) as {
        data?: Array<{ id?: string; input?: Array<{ type?: string; text?: string }> }>;
      };
      const entry = queued.data?.find((item) => item.id === queuedSubmissionId);
      const prompt = entry?.input?.filter((part) => part.type === "text").map((part) => part.text ?? "").join(" ").trim();
      if (!prompt) throw new Error("排队消息已不存在或没有文字内容。");
      const result = await bridge.request("turn/steer", { threadId, expectedTurnId, ...(getClaudeService(bridge)?.owns(threadId)?{clientUserMessageId:`queued:${queuedSubmissionId}`}:{ }),input: entry?.input ?? textInput(prompt) });
      await bridge.request("thread/queue/delete", { threadId, queuedSubmissionId });
      store.touchThreadOwner(threadId);
      return result;
    } finally {
      startingQueuedThreads.delete(threadId);
      if (!guards.activeTurnsByThread.has(threadId)) setTimeout(() => void startNextQueuedTurn(owner, threadId), 0);
    }
  };

  const recoveryPromptForThread = async (threadId: string) => {
    try {
      const source = await findThreadJsonlPathById(threadId);
      return contextRecoveryPrompt(source ? await readContextRecoverySource(source) : "Original source could not be located automatically; use existing task/checkpoint files with bounded reads.");
    } catch (error) {
      console.warn("[context.recovery.source.error]", JSON.stringify({ threadId, error: error instanceof Error ? error.message : String(error) }));
      return contextRecoveryPrompt("Automatic source extraction failed. Recover from existing task/checkpoint files before answering; do not invent progress.");
    }
  };
  const startFallbackContextRecovery = async (
    owner: string,
    threadId: string,
    priorTurnId: string,
    options?: { prompt?: string; plan?: { rootTurnId: string; count: number } }
  ): Promise<void> => {
    const retryCount = contextRecoveryRetries.get(threadId) ?? 0;
    if (retryCount >= 2 || guards.activeTurnsByThread.has(threadId) || guards.startingThreads.has(threadId)) return;
    const threadOwner = store.getThreadOwner(threadId);
    const project = threadOwner ? store.getProject(threadOwner.projectId, owner) : null;
    if (!threadOwner || !project) return;
    contextRecoveryRetries.set(threadId, retryCount + 1);
    try {
      const recoveryPrompt = options?.prompt ?? await recoveryPromptForThread(threadId);
      const savedExecution = store.getThreadExecutionSettings(threadId, owner);
      const approvalPolicy = savedExecution?.approvalPolicy ?? project.defaultApprovalPolicy;
      const sandbox = savedExecution?.sandbox ?? project.defaultSandbox;
      await assertTrackedUserQuotaAvailable(bridge, store, owner, threadId);
      await bridge.request("thread/resume", {
        threadId,
        excludeTurns: true,
        cwd: threadOwner.rootPath,
        config: browserMcpForThread(threadId),
        model: threadOwner.modelOverride ?? project.defaultModel,
        approvalPolicy,
        sandbox
      }, 30_000);
      // A newer user turn may start while resume/quota checks are awaiting RPC.
      // Never race it with a background recovery turn.
      if (guards.activeTurnsByThread.has(threadId) || guards.startingThreads.has(threadId)) return;
      const requestId = `context-recovery:${priorTurnId}:${retryCount + 1}`;
      const turn = await bridge.request("turn/start", {
        threadId,
        input: textInput(recoveryPrompt),
        cwd: threadOwner.rootPath,
        approvalPolicy,
        sandboxPolicy: sandboxPolicy(project, sandbox),
        model: threadOwner.modelOverride ?? project.defaultModel,
        effort: threadOwner.reasoningEffortOverride ?? project.defaultReasoningEffort
      }, 30_000);
      rememberAcceptedTurn(guards, threadId, requestId, turn);
      if (options?.plan) {
        const newTurnId = turnIdFromStartResult(turn);
        if (newTurnId) {
          planContinuationByTurn.set(newTurnId, { rootTurnId: options.plan.rootTurnId, count: options.plan.count });
        }
      }
      store.touchThreadOwner(threadId);
    } catch (error) {
      console.error("[context.recovery.fallback.error]", JSON.stringify({
        owner,
        threadId,
        priorTurnId,
        error: error instanceof Error ? error.message : String(error)
      }));
    }
  };

  // Wi-Fi/ZeroTier can leave a browser TCP socket half-open: the tab still says
  // "open" but no reply or close event arrives. Probe every 15s and terminate
  // only sockets that miss a full ping interval so the client reconnects itself.
  const heartbeat = setInterval(() => {
    // An unreadable member store must not throw out of this timer (process
    // exit). Revocation is skipped for that tick only; every message on these
    // sockets is still refused because isDeletedWebUser fails closed.
    let deletedUsers: ReadonlySet<string>;
    try { deletedUsers = deletedWebUserIds(); } catch { deletedUsers = new Set(); }
    terminals.sweep(user => deletedUsers.has(user));
    for (const client of wss.clients) {
      const userClient = client as UserWebSocket;
      if (userClient.codexUserId && deletedUsers.has(userClient.codexUserId)) {
        client.close(1008, "Account access revoked.");
        continue;
      }
      if (userClient.isAlive === false) {
        client.terminate();
        continue;
      }
      userClient.isAlive = false;
      client.ping();
    }
  }, 15_000);
  wss.on("close", () => clearInterval(heartbeat));
  const modelCatalogUpdated = (data: unknown) => broadcast(wss, { type: "models.updated", data });
  bridge.on("modelCatalogUpdated", modelCatalogUpdated);
  wss.on("close", () => bridge.off("modelCatalogUpdated", modelCatalogUpdated));

  const liveStateFor = (userId: string): LiveStateStore => {
    let state = liveStates.get(userId);
    if (!state) {
      state = new LiveStateStore();
      liveStates.set(userId, state);
    }
    return state;
  };

  // Upstream retries (model at capacity, stream drops) read from codex's log db, keyed by turn id.
  const upstreamRetries = new Map<string, UpstreamRetry>();
  // Set up next to the log reader below; notifications only arrive once the server runs.
  let retryNoticeCheck: RetryNoticeCheck | null = null;
  // A retry is pending while nothing has progressed since codex scheduled it.
  const pendingUpstreamRetry = (turn: WatchdogTurn): UpstreamRetry | null => {
    const retry = upstreamRetries.get(turn.turnId);
    return retry && retry.at + 1000 >= turn.lastProgressAt ? retry : null;
  };
  const sendTurnProgress = (turn: ReturnType<TurnWatchdog["start"]>, state: string, probeStatus?: string) => {
    const waiting = state === "no_progress" || state === "upstream_retry";
    const fast = waiting ? guards.fastRetry?.notice(turn.turnId) : null;
    const retry = waiting && !fast ? pendingUpstreamRetry(turn) : null;
    sendToUser(wss, turn.userId, {
      type: "turn.progress",
      data: fast
        ? { ...watchdogProgressData(turn, "upstream_retry", probeStatus), message: fast.message,
          ...(fast.kind === "stall" ? { stallContinue: { attempt: fast.attempt, maxAttempts: fast.maxAttempts } } : { fastRetry: { attempt: fast.attempt, maxAttempts: fast.maxAttempts } }) }
        : retry
        ? { ...watchdogProgressData(turn, "upstream_retry", probeStatus), message: upstreamRetryMessage(retry) }
        : watchdogProgressData(turn, state === "upstream_retry" ? "no_progress" : state, probeStatus)
    });
  };

  // "Model at capacity" fast retry (capacityFastRetry.ts): interrupts a turn Codex parked for
  // minutes and continues it on the same thread, on the same account until the 4th attempt or
  // until the account evidence says another account does clearly better.
  const fastRetry = new CapacityFastRetry({
    bridge, store, guards, retries,
    findTurn: turnId => turnWatchdog.all().find(candidate => candidate.turnId === turnId) ?? null,
    eligibleThread: (threadId, userId) => !getClaudeService(bridge)?.owns(threadId) && !store.sideChats.forThread(threadId)
      && !store.isThreadArchivedLocal(threadId, userId),
    otherRecovery: (threadId, turnId) => retries.pending(threadId) || contextRecoveryByTurn.has(turnId) || planContinuationByTurn.has(turnId),
    beforeStart: (userId, threadId) => assertTrackedUserQuotaAvailable(bridge, store, userId, threadId),
    capacityFailoverCandidates: input => {
      if (!isAccountPoolBridge(bridge)) return [];
      const allowed = allowedAccountForUser(input.userId);
      return bridge.getCapacityFailoverCandidates(input.threadId, input.model, input.excludedAccountIds)
        .filter(accountId => !allowed || accountId === allowed);
    },
    accountSwitches: {
      leftSince: (threadId, since) => store.accountsLeftSince(threadId, since),
      record: entry => {
        const label = (accountId: string) => isAccountPoolBridge(bridge) ? bridge.getAccountLabel(accountId) : null;
        const record = { threadId: entry.threadId, userId: entry.userId, at: entry.at, turnId: entry.turnId,
          fromAccountId: entry.fromAccountId, fromLabel: label(entry.fromAccountId), toAccountId: entry.toAccountId, toLabel: label(entry.toAccountId),
          reason: entry.reason, detail: { model: entry.model, attempt: entry.attempt, failures: entry.attempt, ...(entry.evidence ? { evidence: entry.evidence } : {}) } };
        const id = store.recordThreadAccountSwitch(record);
        // Open pages update the account tag and add the timeline notice without a reload.
        const change = clientAccountSwitch({ id, ...record });
        sendToUser(wss, entry.userId, { type: "thread.account", data: { threadId: entry.threadId, account: change.to, switch: change } });
      }
    },
    capacityFailover: async input => {
      if (!isAccountPoolBridge(bridge)) return null;
      const owner = store.getThreadOwner(input.threadId);
      if (!owner) throw new Error("会话已不存在，未执行容量切换。");
      const template = asRecord(store.getTurnRecoveryState(input.threadId)?.template);
      const execution = store.getThreadExecutionSettings(input.threadId, input.userId);
      return migrateThreadForCapacity({
        bridge, threadId: input.threadId, model: input.model, targetAccountId: input.targetAccountId, excludedAccountIds: input.excludedAccountIds,
        allowedAccountId: allowedAccountForUser(input.userId),
        resumeParams: {
          cwd: owner.rootPath,
          model: input.model,
          approvalPolicy: execution?.approvalPolicy ?? template.approvalPolicy,
          sandbox: execution?.sandbox ?? template.sandbox,
          config: { ...asRecord(template.config), ...browserMcpForThread(input.threadId) }
        }
      });
    },
    prepare: async (threadId, userId, template) => {
      const owner = store.getThreadOwner(threadId);
      if (!owner) throw new Error("会话已不存在。");
      await resumeThreadIfUnloaded(bridge, threadId, owner.rootPath, { ...asRecord(template?.config), ...browserMcpForThread(threadId) },
        executionSettingsOverrides(store.getThreadExecutionSettings(threadId, userId)));
    },
    accepted: (threadId, requestId, result) => {
      rememberAcceptedTurn(guards, threadId, requestId, result);
      store.touchThreadOwner(threadId);
      return turnIdFromStartResult(result);
    },
    released: (threadId, userId) => { setTimeout(() => void startNextQueuedTurn(userId, threadId), 0); },
    progressChanged: turnId => {
      const turn = turnWatchdog.all().find(candidate => candidate.turnId === turnId);
      if (turn) sendTurnProgress(turn, fastRetry.notice(turnId) || pendingUpstreamRetry(turn) ? "upstream_retry" : turn.diagnosed ? watchdogState(turn) : "active");
    }
  }, { enabled: capacityFastRetryEnabled(), retryLog: new CapacityRetryLog(path.join(serverConfig.dataDir, CAPACITY_RETRY_LOG_NAME)), ...hooks?.fastRetry });
  guards.fastRetry = fastRetry;
  // Failover rollout copies that a later switch superseded (capacityCopyCleanup.ts): shortly after start, then daily.
  const stopCopyCleanup = isAccountPoolBridge(bridge) && capacityCopyCleanupEnabled()
    ? scheduleCapacityCopyCleanup({
      accounts: () => readPoolAccounts(process.env.CODEX_WEB_ACCOUNT_POOL_FILE),
      currentAccountOf: threadId => bridge.getKnownThreadAccount(threadId)?.id ?? null,
      dryRun: capacityCopyCleanupDryRun()
    })
    : () => undefined;

  const ownerForEnvelope = (envelope: RpcEnvelope): string | null => {
    const threadId = notificationThreadId(envelope);
    if (threadId) {
      return store.getThreadOwner(threadId)?.userId ?? null;
    }
    const turnId = notificationTurnId(envelope);
    if (turnId) {
      const turnOwner = turnOwners.get(turnId);
      if (turnOwner) {
        return turnOwner;
      }
    }
    const processId = notificationProcessId(envelope);
    return processId ? processOwners.get(processId) ?? null : null;
  };

  const processBridgeNotification = (message: RpcEnvelope) => {
    const owner = ownerForEnvelope(message);
    if (!owner) {
      return;
    }

    const turnId = notificationTurnId(message);
    if (turnId && message.method === "turn/completed") {
      // Ignore duplicate terminal delivery, including late failure events from
      // the old stream after a replacement turn has already started.
      if (guards.settledTurnIds.has(turnId)) return;
      guards.settledTurnIds.add(turnId);
      if (guards.settledTurnIds.size > 2048) guards.settledTurnIds.delete(guards.settledTurnIds.values().next().value!);
    }
    if (turnId && ["turn/completed", "turn/started"].includes(message.method ?? "")) {
      streamJournal.flushPrefix(JSON.stringify([owner,turnId]).slice(0,-1)+",");
    }
    // Deferred tool snapshots go out before any item lifecycle event, turn
    // boundary or error of this owner; only stream deltas and periodic updates
    // (turn diff, token usage) may overtake them. Keyed without the turn id,
    // which a first event can lack.
    const method = message.method ?? "";
    if ((method.startsWith("item/") && !/delta$/i.test(method)) || method === "turn/started" || method === "turn/completed" || method === "error") {
      liveToolOutput.flushPrefix(JSON.stringify([owner]).slice(0,-1)+",");
    }
    const threadIdForWatchdog = notificationThreadId(message);
    if (threadIdForWatchdog && turnId && ["turn/started", "turn/completed"].includes(message.method ?? "")) {
      const side = store.sideChats.forThread(threadIdForWatchdog);
      if (side?.status === "closing") {
        void settleClosedSideChat(bridge, store, side.id, side.userId, threadIdForWatchdog, message.method === "turn/started" ? turnId : null)
          .catch(error => console.error("[side-chat.close.failed]", error instanceof Error ? error.message : String(error)));
      } else {
        const turn = asRecord(asRecord(message.params).turn);
        store.sideChats.turn(threadIdForWatchdog, turnId, message.method === "turn/completed", turn.status === "failed" ? pickString(asRecord(turn.error).message, "侧边会话执行失败。") : undefined);
      }
    }
    const accountId = notificationAccountId(message);
    const retryNotice = parseRetryNotification(message, accountId, Date.now());
    if (retryNotice) retryNoticeCheck?.notice(retryNotice);
    const questionIdentity = questionNotificationIdentity(message);
    if (questionIdentity) {
      const question = readLiveQuestionNotification(message)!;
      notifyQuestion(owner, questionIdentity.threadId, questionIdentity.itemId, parseQuestionTool(question.tool, question.input)?.map(q => q.title).join("；"));
    }
    if (message.method === "serverRequest/resolved") {
      const requestId = asRecord(message.params).requestId as number | string | undefined;
      if (requestId !== undefined && pendingApprovalOwners.get(requestId) === owner) {
        pendingApprovalOwners.delete(requestId);
        const pending = pendingApprovalTurns.get(requestId);
        pendingApprovalTurns.delete(requestId);
        if (pending) {
          const progress = turnWatchdog.progress(pending.userId, pending.accountId, pending.threadId, pending.turnId ?? "", "serverRequest/resolved");
          if (progress) {
            const phase = pendingRequestPhase(bridge.getPendingServerRequests(), pending.threadId, pending.turnId);
            if (phase) turnWatchdog.setPhase(owner, pending.accountId, pending.threadId, pending.turnId, phase);
            sendTurnProgress(progress.turn, phase ?? "active");
          }
        }
      }
    }
    if (threadIdForWatchdog && message.method === "turn/completed") {
      const completedTurn = asRecord(asRecord(message.params).turn);
      const status = completedTurn.status;
      if (status === "failed" && isDisconnectedStreamError(completedTurn.error)) {
        guards.disconnectedThreads.add(threadIdForWatchdog);
      } else if (status === "completed") {
        guards.disconnectedThreads.delete(threadIdForWatchdog);
      }
      // A capacity fast-retry interrupt is followed by a continuation: leave the browser to the agent.
      if ((status === "failed" || (status === "interrupted" && !(turnId && fastRetry.poolInterrupted(threadIdForWatchdog, turnId))))
        && browserService?.get(owner, threadIdForWatchdog)) {
        void browserService.control(owner, threadIdForWatchdog, "human").catch(() => undefined);
      }
    }
    if (turnId && threadIdForWatchdog && message.method === "turn/started") {
      retries.started(threadIdForWatchdog, turnId);
      if (guards.startingThreads.has(threadIdForWatchdog) && store.getTurnRecoveryState(threadIdForWatchdog)?.cancelled === false) {
        guards.recoverableTurnIds.add(turnId);
      }
      turnWatchdog.start(owner, accountId, threadIdForWatchdog, turnId);
      fastRetry.turnStarted(threadIdForWatchdog, turnId);
    }
    const progressMethod = meaningfulTurnProgressMethod(message);
    if(turnId&&threadIdForWatchdog&&['runtime/claudeBackgroundWait','runtime/claudeTasks','runtime/claudeTaskProgress'].includes(message.method??'')){
      const params=asRecord(message.params),tasks=Array.isArray(params.tasks)?params.tasks.map(asRecord):[];
      turnWatchdog.progress(owner,accountId,threadIdForWatchdog,turnId,message.method!);
      if(message.method!=='runtime/claudeTaskProgress')turnWatchdog.setPhase(owner,accountId,threadIdForWatchdog,turnId,Number(params.pendingTasks)>0||tasks.some(task=>task.background&&task.status==='running')?'waiting_subagents':'running');
    }
    if (turnId && threadIdForWatchdog && progressMethod) {
      const progress = turnWatchdog.progress(owner, accountId, threadIdForWatchdog, turnId, progressMethod);
      const pendingPhase = pendingRequestPhase(bridge.getPendingServerRequests(), threadIdForWatchdog, turnId);
      if (pendingPhase) turnWatchdog.setPhase(owner, accountId, threadIdForWatchdog, turnId, pendingPhase);
      // 上游重试结束后（这一轮重新有了进展）也要通知前端收起重试提示。
      const fastRetryConnected = fastRetry.progress(threadIdForWatchdog, turnId, message);
      const hadUpstreamRetry = upstreamRetries.delete(turnId) || fastRetryConnected;
      if (progress && (progress.resumed || hadUpstreamRetry)) sendTurnProgress(progress.turn, pendingPhase ?? "active");
    }
    if (message.method === "thread/status/changed" && threadIdForWatchdog) {
      const tracked = turnWatchdog.get(owner, accountId, threadIdForWatchdog);
      const status = asRecord(asRecord(message.params).status);
      if (tracked && status.type === "active") {
        const phase = pendingRequestPhase(bridge.getPendingServerRequests(), threadIdForWatchdog, tracked.turnId)
          ?? phaseFromProbe(status.activeFlags);
        const previous = tracked.phase;
        turnWatchdog.setPhase(owner, accountId, threadIdForWatchdog, tracked.turnId, phase,
          Array.isArray(status.activeFlags) ? status.activeFlags.map(String) : undefined);
        if (previous !== phase) sendTurnProgress(tracked, phase === "running" ? (tracked.diagnosed ? "no_progress" : "active") : watchdogState(tracked));
      }
    }
    if (message.method === "thread/tokenUsage/updated" && turnId) fastRetry.tokenUsage(turnId, asRecord(message.params));
    if (message.method === "turn/diff/updated" && turnId) {
      const threadId = notificationThreadId(message)
        ?? [...guards.activeTurnsByThread].find(([, activeTurnId]) => activeTurnId === turnId)?.[0];
      const diff = asRecord(message.params).diff;
      if (threadId && typeof diff === "string") {
        try {
          store.saveTimelineItem(threadId, turnId, {
            id: `turn-diff:${turnId}`,
            type: "fileChange",
            source: "turnDiff",
            changes: changesFromTurnDiff(diff),
            timelineAt: new Date().toISOString()
          });
        } catch (error) {
          console.warn("Could not persist turn diff", { threadId, turnId, error });
        }
      }
    }
    const state = liveStateFor(owner);
    const suppressRawCompact = rawCompactFilter.observe(message);
    const recordLiveState = !suppressRawCompact || notificationIsContextCompaction(message);
    const completingAgentMessages = turnId && message.method === "turn/completed"
      ? state.snapshot().agentMessages
        .filter((item) => item.turnId === turnId && item.streamState !== "superseded")
        .sort((left, right) => left.sequence - right.sequence)
      : [];
    if (turnId && message.method === "turn/started") {
      turnOwners.set(turnId, owner);
      const threadId = notificationThreadId(message);
      if (threadId) {
        guards.activeTurnsByThread.set(threadId, turnId);
      }
    }

    const liveUpdate = recordLiveState ? state.recordNotification(message) : null;
    const agentRecoveryUpdates = recordLiveState ? state.recordAgentRecovery(message) : [];
    for (const item of agentRecoveryUpdates) {
      const key = JSON.stringify([owner, item.turnId, item.itemId]);
      streamJournal.flush(key);
      store.saveTimelineItem(item.threadId!, item.turnId!, journalItem({ kind: "agent", item }));
      sendToUser(wss, owner, { type: "live.agent", data: item });
    }
    if (liveUpdate?.kind === "tool" && liveUpdate.item.threadId && liveUpdate.item.turnId) {
      if (!liveUpdate.item.internal && (message.method === "item/started" || message.method === "item/completed")) {
        retries.toolProgress(liveUpdate.item.threadId, liveUpdate.item.turnId, liveUpdate.item.itemId, liveUpdate.item.completed);
      }
      const label = liveUpdate.item.tool.toLowerCase();
      const phase = pendingRequestPhase(bridge.getPendingServerRequests(), liveUpdate.item.threadId, liveUpdate.item.turnId) ?? (liveUpdate.item.completed
        ? "running"
        : label.includes("collab") || label.includes("agent") ? "waiting_subagents" : "tool_running");
      turnWatchdog.setPhase(owner, accountId, liveUpdate.item.threadId, liveUpdate.item.turnId, phase);
    }
    const recovery = turnId ? contextRecoveryByTurn.get(turnId) : undefined;
    const suppressGenericRecoveryMessage = Boolean(
      recovery
      && liveUpdate?.kind === "agent"
      && isPotentialGenericContextLossReply(liveUpdate.item.text)
    );
    const suppressInternalToolMessage = liveUpdate?.kind === "tool" && liveUpdate.item.internal;
    if (
      liveUpdate?.item.threadId
      && liveUpdate.item.turnId
      && !suppressGenericRecoveryMessage
      && !suppressInternalToolMessage
    ) {
      const persist = () => store.saveTimelineItem(liveUpdate.item.threadId!, liveUpdate.item.turnId!, journalItem(liveUpdate));
      if ((liveUpdate.kind === "agent" && message.method === "item/agentMessage/delta") || (liveUpdate.kind === "reasoning" && message.method === "item/reasoning/summaryTextDelta")) {
        const delta=asRecord(message.params).delta;
        streamJournal.enqueue(JSON.stringify([owner,liveUpdate.item.turnId,liveUpdate.item.itemId]),persist,typeof delta === "string" && delta.length === liveUpdate.item.text.length);
      } else if (liveUpdate.kind === "tool" && isToolOutputDelta(message.method)) {
        // One synchronous SQLite upsert per output chunk stalled the event loop for every client.
        streamJournal.enqueue(JSON.stringify([owner,liveUpdate.item.turnId,liveUpdate.item.itemId]),persist);
      } else {
        streamJournal.flush(JSON.stringify([owner,liveUpdate.item.turnId,liveUpdate.item.itemId]));
        persist();
      }
    }
    const suppressCommentaryAgentNotification = liveUpdate?.kind === "reasoning"
      && (message.method === "item/agentMessage/delta" || asRecord(asRecord(message.params).item).phase === "commentary");
    if (!suppressRawCompact && !suppressCommentaryAgentNotification) {
      sendToUser(wss, owner, { type: "codex.notification", data: message });
    }
    if (liveUpdate?.kind === "reasoning") {
      sendToUser(wss, owner, { type: "live.reasoning", data: liveUpdate.item });
    } else if (liveUpdate?.kind === "tool" && !suppressInternalToolMessage) {
      const item = liveUpdate.item;
      const key = JSON.stringify([owner, item.itemId]);
      if (isToolOutputDelta(message.method)) liveToolOutput.enqueue(key, () => sendToUser(wss, owner, { type: "live.tool", data: item }));
      else {
        liveToolOutput.flush(key);
        sendToUser(wss, owner, { type: "live.tool", data: item });
      }
    } else if (liveUpdate?.kind === "agent" && !suppressGenericRecoveryMessage) {
      const delta=asRecord(message.params).delta;
      if (message.method === "item/agentMessage/delta" && typeof delta === "string") sendAgentDelta(wss,owner,liveUpdate.item,delta);
      else sendToUser(wss, owner, { type: "live.agent", data: liveUpdate.item });
    }

    if (
      liveUpdate?.kind === "tool"
      && liveUpdate.item.threadId
      && liveUpdate.item.turnId
      && guards.recoverableTurnIds.has(liveUpdate.item.turnId)
      && isContextCompactionItem(liveUpdate.item)
    ) {
      const attempt = nextContextRecoveryAttempt(contextRecoveryByTurn.get(liveUpdate.item.turnId), liveUpdate.item.threadId, liveUpdate.item.itemId);
      if (attempt) {
        contextRecoveryByTurn.set(liveUpdate.item.turnId, attempt);
        const recoveryTurnId = liveUpdate.item.turnId;
        const recoveryThreadId = liveUpdate.item.threadId;
        void (async () => {
          const prompt = await recoveryPromptForThread(recoveryThreadId);
          if (contextRecoveryByTurn.get(recoveryTurnId) !== attempt
            || !guards.recoverableTurnIds.has(recoveryTurnId)
            || guards.activeTurnsByThread.get(recoveryThreadId) !== recoveryTurnId) return;
          await bridge.request("turn/steer", {
            threadId: recoveryThreadId,
            expectedTurnId: recoveryTurnId,
            input: textInput(prompt)
          });
        })().then(() => {
          if (contextRecoveryByTurn.get(recoveryTurnId) === attempt) {
            contextRecoveryByTurn.set(recoveryTurnId, { ...attempt, steerStatus: "accepted" });
          }
        }).catch((error) => {
          if (contextRecoveryByTurn.get(recoveryTurnId) === attempt) {
            contextRecoveryByTurn.set(recoveryTurnId, { ...attempt, steerStatus: "failed" });
          }
          console.error("[context.recovery.steer.error]", JSON.stringify({
            threadId: recoveryThreadId,
            turnId: recoveryTurnId,
            error: error instanceof Error ? error.message : String(error)
          }));
        });
      }
    }

    const maybe = message as { method?: string; params?: { processId?: string; deltaBase64?: string; stream?: string } };
    if (maybe.method === "command/exec/outputDelta" && maybe.params?.deltaBase64) {
      sendToUser(wss, owner, {
        type: "terminal.output",
        data: {
          processId: maybe.params.processId,
          stream: maybe.params.stream,
          text: Buffer.from(maybe.params.deltaBase64, "base64").toString("utf8")
        }
      });
    }

    if (turnId && message.method === "turn/completed") {
      const completedRecovery = contextRecoveryByTurn.get(turnId);
      const completedPlan = turnId ? planContinuationByTurn.get(turnId) : undefined;
      const latestAgent = completingAgentMessages.at(-1);
      const latestAgentText = latestAgent?.text ?? "";
      const turnStatus = pickString(asRecord(asRecord(message.params).turn).status);
      const completedThreadIdForFinal = notificationThreadId(message);
      if (completedThreadIdForFinal && turnStatus === "completed"
        && latestAgent && latestAgent.text.trim() && !isInternalAgentMessageText(latestAgent.text, latestAgent.phase)) {
        const finalAnswerItem = journalItem({ kind: "agent", item: latestAgent });
        finalAnswerItem.phase = "final_answer";
        finalAnswerItem.completed = true;
        finalAnswerItem.streamState = "completed";
        store.saveTimelineItem(completedThreadIdForFinal, turnId, finalAnswerItem);
        sendToUser(wss, owner, { type: "live.agent", data: { ...latestAgent, phase: "final_answer", completed: true, streamState: "completed" } });
      }
      const needsFallbackRecovery = turnStatus === "completed" && Boolean(completedRecovery && isGenericContextLossReply(latestAgentText));
      const completedThreadId = notificationThreadId(message);
      if (completedThreadId) guards.completedTurnsByThread.set(completedThreadId, turnId);
      const completedItems = completedThreadId ? store.readTimelineItems(completedThreadId, turnId) : [];
      const latestAgentItem = [...completedItems].reverse().find((item) => item.type === "agentMessage" && item.streamState !== "superseded");
      const latestAgentOrder = Number(latestAgentItem?.timelineOrder ?? latestAgent?.sequence);
      const hasToolAfterLatestAgent = Number.isFinite(latestAgentOrder)
        ? completedItems.some((item) => item.type === "toolCall" && Number(item.timelineOrder) > latestAgentOrder)
        : false;
      const nextPlanCount = (completedPlan?.count ?? 0) + 1;
      const needsPlanContinuation = turnStatus === "completed"
        && nextPlanCount <= 2
        && isPlanOnlyContinuationReply(latestAgentText)
        && !hasToolAfterLatestAgent;
      const runtimeExited = asRecord(message.params).runtimeExited === true;
      // The pool's own capacity fast-retry interrupt: no stop record, recovery card, alert or push;
      // the hidden continuation turn takes over (capacityFastRetry.ts).
      const fastRetryContinues = Boolean(completedThreadId)
        && fastRetry.turnCompleted(completedThreadId!, turnId, turnStatus, runtimeExited || resourceStops.has(turnId));
      const nativeError = resourceStops.get(turnId) ?? asRecord(asRecord(message.params).turn).error;
      resourceStops.delete(turnId);
      if (fastRetryContinues) {
        // Pages without a recovery entry would read the interrupted last turn as an unexplained
        // stop until the continuation shows up; the error-free state keeps the card closed.
        const state = store.getTurnRecoveryState(completedThreadId!);
        if (state) sendToUser(wss, owner, { type: "turn.recovery", data: publicRecovery(state) });
      } else if (completedThreadId && turnStatus === "interrupted") retries.interrupted(owner, completedThreadId, turnId, nativeError);
      else if (completedThreadId && nativeError) retries.failed(owner, completedThreadId, turnId, nativeError,
        guards.recoverableTurnIds.has(turnId) || retries.pending(completedThreadId));
      else if (completedThreadId && turnStatus === "completed") retries.completed(completedThreadId, turnId);
      else if (completedThreadId && turnStatus === "failed") retries.failed(owner, completedThreadId, turnId,
        new AppError("request_failed", "本轮处理失败，运行时未提供具体错误原因。"), false);
      if (completedThreadId && nativeError && turnStatus !== "completed" && !fastRetryContinues) reportTurnFailure(store, { userId: owner, accountId, threadId: completedThreadId, turnId }, nativeError, retries.pending(completedThreadId));
      const needsRecovery = !runtimeExited && (needsFallbackRecovery || needsPlanContinuation);
      if (completedThreadId) {
        for (const item of completedItems) {
          if (item.type !== "agentMessage" && item.completed === false) store.saveTimelineItem(completedThreadId, turnId, { ...item, completed: true });
        }
      }
      invalidateTrackedQuotaCacheForUser(owner);
      turnOwners.delete(turnId);
      guards.recoverableTurnIds.delete(turnId);
      contextRecoveryByTurn.delete(turnId);
      planContinuationByTurn.delete(turnId);
      const threadId = notificationThreadId(message);
      if (threadId) {
        const activeTurn = guards.activeTurnsByThread.get(threadId);
        if (activeTurn === turnId || activeTurn?.startsWith("pending:")) {
          guards.activeTurnsByThread.delete(threadId);
        }
        if (runtimeExited) {
          contextRecoveryRetries.delete(threadId);
          setTimeout(() => void startNextQueuedTurn(owner, threadId), 0);
        } else if (needsRecovery) {
          setTimeout(() => void startFallbackContextRecovery(
            owner,
            threadId,
            turnId,
            needsFallbackRecovery
              ? undefined
              : {
                prompt: continuationRecoveryPrompt(),
                plan: { rootTurnId: completedPlan?.rootTurnId ?? turnId, count: nextPlanCount }
              }
          ), 0);
        } else if (completedRecovery || completedPlan) {
          contextRecoveryRetries.delete(threadId);
          setTimeout(() => void startNextQueuedTurn(owner, threadId), 0);
        } else {
          setTimeout(() => void startNextQueuedTurn(owner, threadId), 0);
        }
        const finishedWatchdogTurn = turnWatchdog.finish(owner, accountId, threadId, turnId);
        if (finishedWatchdogTurn) {
          const progressState = turnStatus === "failed" ? "failed" : turnStatus === "interrupted" ? "interrupted" : "completed";
          sendTurnProgress(finishedWatchdogTurn, progressState);
        }
        if (turnStatus === "completed" && !needsRecovery) {
          const threadOwner = store.getThreadOwner(threadId);
          void sendUserPush(store, owner, {
            type: "completed",
            threadId,
            projectId: threadOwner?.projectId,
            title: "Codex 已完成回答",
            body: "点开查看本轮结果",
            preview: [...completingAgentMessages].reverse().find(item => item.text.trim())?.text
          }).catch((error) => console.warn("Completion push failed", error));
        }
      }
    }
  };
  bridge.on("notification", processBridgeNotification);
  const sessionTasks = new SessionTaskRunner(bridge, store, {
    registry: guards,
    beforeStart: (userId, threadId) => assertTrackedUserQuotaAvailable(bridge, store, userId, threadId),
    retryPending: threadId => retries.pending(threadId),
    accepted: (threadId, requestId, result, autonomous) => {
      rememberAcceptedTurn(guards, threadId, requestId, result);
      // An ambiguous delegated operation must not replay an older user's turn
      // template. Its durable task record exposes the result for inspection.
      const turnId = turnIdFromStartResult(result);
      if (autonomous && turnId) guards.recoverableTurnIds.delete(turnId);
    }
  });
  wss.on("close", () => sessionTasks.close());

  // Auto-interrupt turns that made no progress for too long (e.g. a compaction
  // or model stream that hung on a network blip). Waiting states are exempt.
  // Remote-compaction failures reported on runtime stderr, keyed by turn id.
  const compactFailures = new Map<string, { reason: string; at: number; final: boolean }>();
  const compactFailureGraceMs = Number(process.env.TURN_COMPACT_FAILURE_GRACE_MS) || 120_000;
  const compactRetryLimitMs = Number(process.env.TURN_COMPACT_RETRY_LIMIT_MS) || 25 * 60_000;
  bridge.on("stderr", (message: unknown) => {
    const text = String(message);
    for (const line of text.replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
      // Keep only the upstream-health signal (retries, capacity, stream drops); never full stderr.
      // Only codex's own tracing lines ("<ts>  WARN ...: codex_xxx::module: msg"), never
      // arbitrary stderr: tool/command output can contain user data or credentials.
      if (/^(\[[\w-]+\]\s+)?\d{4}-\d\d-\d\dT\S+Z\s+(WARN|ERROR)\s/.test(line.trim()) && /\bcodex_[a-z_]+(::[a-z_]+)*:\s/.test(line)
        && /(retry|capacity|compaction|stream|disconnect|rate.?limit|overloaded|timed? ?out|status=5\d\d)/i.test(line)) {
        console.warn("[runtime.stderr.upstream]", line.trim().replace(/\s+/g, " ").slice(-600));
      }
    }
    for (const failure of parseCompactFailures(text)) {
      if (!compactFailures.has(failure.turnId)) setTimeout(() => compactFailures.delete(failure.turnId), 2 * 60 * 60_000).unref?.();
      compactFailures.set(failure.turnId, { reason: failure.reason, at: Date.now(), final: failure.final });
      console.warn("[turn.compact_error]", JSON.stringify(failure));
    }
  });
  const createRetryMonitor = hooks?.retryMonitor ?? ((onRetry: (retry: UpstreamRetry) => void) => new UpstreamRetryMonitor(process.env.CODEX_WEB_ACCOUNT_POOL_FILE, onRetry));
  const handleUpstreamRetry = (retry: UpstreamRetry) => {
    // The same attempt may come from the log reader and from a notice stand-in (RetryNoticeCheck).
    const previous = upstreamRetries.get(retry.turnId);
    if (previous && previous.retries === retry.retries && Math.abs(previous.at - retry.at) < 120_000) {
      if (previous.delayMs === NOTICE_ASSUMED_DELAY_MS && retry.delayMs !== null) previous.delayMs = retry.delayMs;
      return;
    }
    if (!upstreamRetries.has(retry.turnId)) setTimeout(() => upstreamRetries.delete(retry.turnId), 2 * 60 * 60_000).unref?.();
    upstreamRetries.set(retry.turnId, retry);
    const { reason, ...rest } = retry;
    console.warn("[turn.upstream_retry]", JSON.stringify({ ...rest, reason: reason.slice(0, 120) }));
    if (retry.kind === "compact") {
      if (!compactFailures.has(retry.turnId)) setTimeout(() => compactFailures.delete(retry.turnId), 2 * 60 * 60_000).unref?.();
      compactFailures.set(retry.turnId, { reason: retry.reason, at: retry.at,
        final: retry.retries !== null && retry.maxRetries !== null && retry.retries >= retry.maxRetries });
    }
    fastRetry.onUpstreamRetry(retry);
    const turn = turnWatchdog.all().find((candidate) => candidate.turnId === retry.turnId);
    if (turn) sendTurnProgress(turn, "upstream_retry");
  };
  // A capacity retry Codex announced but the log reader never reported: its log format changed.
  retryNoticeCheck = new RetryNoticeCheck((notice) => {
    console.warn("[turn.upstream_retry.log_missing]", JSON.stringify({ accountId: notice.accountId, turnId: notice.turnId, retries: notice.retries, maxRetries: notice.maxRetries }));
    const entry = readPoolAccounts(process.env.CODEX_WEB_ACCOUNT_POOL_FILE).find(account => account.id === notice.accountId);
    handleUpstreamRetry({ accountId: notice.accountId, accountKind: entry?.kind === "api-provider" ? "api-provider" : "codex-account", turnId: notice.turnId, kind: "sampling",
      retries: notice.retries, maxRetries: notice.maxRetries, delayMs: NOTICE_ASSUMED_DELAY_MS, reason: notice.reason, at: notice.at });
  }, hooks?.retryNoticeGraceMs);
  const retryMonitor = createRetryMonitor((retry) => {
    retryNoticeCheck!.record(retry);
    handleUpstreamRetry(retry);
  });
  // With fast retry on, accounts with a running turn are read every ~2.5 s instead of 10 s.
  retryMonitor.start(fastRetry.enabled ? { activeAccounts: () => turnWatchdog.all().map(turn => turn.accountId) } : undefined);
  // After a scheduled sampling retry, allow its delay plus this long for the retried request.
  const upstreamRetryGraceMs = Number(process.env.TURN_UPSTREAM_RETRY_GRACE_MS) || 6 * 60_000;
  const upstreamRetryHardLimitMs = Number(process.env.TURN_UPSTREAM_RETRY_HARD_LIMIT_MS) || 50 * 60_000;
  const autoInterruptMs = Number(process.env.TURN_AUTO_INTERRUPT_MS) || 10 * 60_000;
  const autoInterruptToolMs = Number(process.env.TURN_AUTO_INTERRUPT_TOOL_MS) || 30 * 60_000;
  const autoInterrupted = new Set<string>();
  const maybeAutoInterrupt = (turn: WatchdogTurn): void => {
    if (!turn.turnId || autoInterrupted.has(turn.turnId)) return;
    if (turn.phase === "waiting_approval" || turn.phase === "waiting_user_input" || turn.phase === "waiting_subagents") return;
    const silentForMs = Math.max(0, Date.now() - turn.lastProgressAt);
    const compactFailure = compactFailures.get(turn.turnId);
    const failureUnresolved = !!compactFailure && turn.lastProgressAt <= compactFailure.at;
    // Terminal compaction failure: stop soon and show the upstream reason.
    const compactStuck = failureUnresolved && compactFailure!.final && Date.now() - compactFailure!.at >= compactFailureGraceMs;
    // Codex is still waiting to retry a failed compaction: retries can succeed after
    // several minutes, so allow longer than the normal no-progress limit.
    const limit = failureUnresolved && !compactFailure!.final ? compactRetryLimitMs
      : turn.phase === "tool_running" ? autoInterruptToolMs : autoInterruptMs;
    if (!compactStuck && silentForMs < limit) return;
    // Codex scheduled a delayed retry (e.g. "model at capacity" waits ~5 min): not hung.
    const upstreamRetry = pendingUpstreamRetry(turn);
    if (!compactStuck && upstreamRetry && upstreamRetry.kind === "sampling" && silentForMs < upstreamRetryHardLimitMs
      && Date.now() < upstreamRetry.at + (upstreamRetry.delayMs ?? 5 * 60_000) + upstreamRetryGraceMs) return;
    const turnId = turn.turnId;
    autoInterrupted.add(turnId);
    setTimeout(() => autoInterrupted.delete(turnId), 2 * 60 * 60_000).unref?.();
    const detail = { userId: turn.userId, accountId: turn.accountId, threadId: turn.threadId, turnId, silentForMs, phase: turn.phase, lastProgressMethod: turn.lastProgressMethod, compactError: compactFailure?.reason, upstreamRetry: upstreamRetry ? `${upstreamRetry.kind} ${upstreamRetry.retries}/${upstreamRetry.maxRetries}` : undefined };
    const upstreamCapacity = !failureUnresolved && upstreamRetry && /at capacity/i.test(upstreamRetry.reason);
    const stopAndAsk = () => {
      console.warn("[turn.watchdog.auto_interrupt]", JSON.stringify(detail));
      resourceStops.set(turnId, new AppError(failureUnresolved ? "compact_failed" : upstreamCapacity ? "upstream_capacity" : "stalled_turn",
        failureUnresolved ? compactFailureMessage(compactFailure!.reason)
          : upstreamCapacity ? `OpenAI 服务端持续返回「模型容量不足」(Selected model is at capacity)，已等待 ${Math.round(silentForMs / 60_000)} 分钟仍未恢复，本轮已自动中断。请稍后输入“继续”，或切换到其他模型。`
          : `本轮已 ${Math.round(silentForMs / 60_000)} 分钟没有任何进展，已自动中断。请输入“继续”或重新发送。`,
        `silentForMs=${silentForMs} phase=${turn.phase} last=${turn.lastProgressMethod ?? "unknown"}`));
      reportAutoInterrupt(store, detail, resourceStops.get(turnId)!);
      void bridge.request("turn/interrupt", { threadId: turn.threadId, turnId }, 10_000).catch((error) => {
        console.error("[turn.watchdog.auto_interrupt_failed]", JSON.stringify({ ...detail, error: error instanceof Error ? error.message : String(error) }));
        retries.failed(turn.userId, turn.threadId, turnId, error, false);
      });
    };
    // A stall or a compaction that kept failing (not a capacity wait) is interrupted and continued on the
    // same thread with a hidden note, at most twice per user turn (capacityFastRetry.ts stallContinue).
    // The continuation compacts again before its first request, so a failed compaction is retried at once.
    if (!upstreamCapacity) {
      const declined = fastRetry.stallContinue(turn, "watchdog", silentForMs, stopAndAsk, failureUnresolved ? "compact_failed" : "stall");
      if (!declined) {
        console.warn("[turn.watchdog.auto_continue]", JSON.stringify(detail));
        return;
      }
      if (declined !== "disabled") console.warn("[turn.watchdog.auto_continue_declined]", JSON.stringify({ ...detail, reason: declined }));
    }
    stopAndAsk();
  };

  const runWatchdogProbe = async (claim: WatchdogProbeClaim): Promise<void> => {
    const turn = claim.turn;
    if (claim.shouldDiagnose) {
      const phase = watchdogState(turn);
      console.warn("[turn.watchdog.no_progress]", JSON.stringify({
        userId: turn.userId,
        accountId: turn.accountId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        silentForMs: Math.max(0, Date.now() - turn.lastProgressAt),
        lastProgressMethod: turn.lastProgressMethod,
        phase
      }));
      sendTurnProgress(turn, phase);
    }
    try {
      if (!store.userCanAccessThread(turn.threadId, turn.userId)) {
        turnWatchdog.failProbe(turn.userId, turn.accountId, turn.threadId, turn.turnId, claim.token);
        return;
      }
      // AccountPoolBridge routes thread/read to the pinned account. This is a
      // bounded read-only observation and must never count as turn progress.
      const response = await bridge.request("thread/read", { threadId: turn.threadId, includeTurns: false }, 10_000);
      const thread = asRecord(asRecord(response).thread);
      const status = asRecord(thread.status);
      const statusName = pickString(status.type, "unknown");
      const flagsRaw = Array.isArray(status.activeFlags) ? status.activeFlags : [];
      const flags = flagsRaw.map((flag) => typeof flag === "string" ? flag : pickString(asRecord(flag).type ?? asRecord(flag).name ?? asRecord(flag).flag)).filter(Boolean);
      const resolved = turnWatchdog.resolveProbe(turn.userId, turn.accountId, turn.threadId, turn.turnId, claim.token, statusName, flags);
      if (!resolved) return; // A newer turn replaced this probe while it was in flight.
      const pendingPhase = pendingRequestPhase(bridge.getPendingServerRequests(), turn.threadId, turn.turnId);
      if (pendingPhase) turnWatchdog.setPhase(turn.userId, turn.accountId, turn.threadId, turn.turnId, pendingPhase);
      const liveTurn = liveStateFor(turn.userId).snapshot().toolItems
        .find((item) => item.threadId === turn.threadId && item.turnId === turn.turnId && !item.completed);
      if (liveTurn && resolved.turn.phase === "running") {
        const label = liveTurn.tool.toLowerCase();
        // Context compaction is a model call, not a user tool: keep the 10-minute limit.
        if (!label.includes("compaction")) turnWatchdog.setPhase(turn.userId, turn.accountId, turn.threadId, turn.turnId,
          label.includes("collab") || label.includes("agent") ? "waiting_subagents" : "tool_running");
      }
      sendTurnProgress(turn, watchdogState(turn), statusName);
      maybeAutoInterrupt(resolved.turn);
    } catch (error) {
      const probeStillCurrent = turnWatchdog.failProbe(turn.userId, turn.accountId, turn.threadId, turn.turnId, claim.token);
      if (!probeStillCurrent) return;
      maybeAutoInterrupt(turn);
      console.warn("[turn.watchdog.probe.error]", JSON.stringify({
        userId: turn.userId,
        accountId: turn.accountId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        error: error instanceof Error ? error.message : String(error)
      }));
    }
  };

  const watchdogInterval = setInterval(() => {
    // Checked here, independent of probes: a wedged runtime may never answer one.
    for (const turn of turnWatchdog.all()) maybeAutoInterrupt(turn);
    for (const claim of turnWatchdog.claimDueProbes()) void runWatchdogProbe(claim);
  }, 15_000);
  watchdogInterval.unref?.();
  wss.on("close", () => { clearInterval(watchdogInterval); retryMonitor.stop(); retryNoticeCheck?.stop(); fastRetry.close(); stopCopyCleanup(); });

  bridge.on("serverRequest", (request) => {
    const owner = ownerForEnvelope(request as RpcEnvelope);
    if (owner) {
      if (request.id !== undefined && (isUserInputRequest(request.method) || isApprovalRequest(request.method))) {
        pendingApprovalOwners.set(request.id, owner);
        const threadId = notificationThreadId(request as RpcEnvelope);
        if (threadId) {
          const turnId = notificationTurnId(request as RpcEnvelope);
          const accountId = notificationAccountId(request as RpcEnvelope);
          pendingApprovalTurns.set(request.id, { userId: owner, accountId, threadId, turnId });
          const phase = isUserInputRequest(request.method) ? "waiting_user_input" : "waiting_approval";
          if (!isUserInputRequest(request.method) || asRecord(request.params).isBlocking !== false) {
            const waiting = turnWatchdog.setPhase(owner, accountId, threadId, turnId, phase);
            if (waiting) sendTurnProgress(waiting, phase);
          }
          if (isUserInputRequest(request.method)) notifyQuestion(owner, threadId, pickString(asRecord(request.params).itemId) || String(request.id), parseQuestionTool("request_user_input", request.params)?.map(q => q.title).join("；"));
          else void sendUserPush(store, owner, {
            type: "approval",
            threadId,
            projectId: store.getThreadOwner(threadId)?.projectId,
            title: "Codex 等待批准",
            body: "点开查看待批准的操作"
          }).catch((error) => console.warn("Approval push failed", error));
        }
      }
      sendToUser(wss, owner, { type: "codex.serverRequest", data: request });
    }
  });

  bridge.on("status", (status) => {
    const statusRecord = asRecord(status);
    if (statusRecord.state === "resource_pressure") {
      for (const turn of turnWatchdog.activeForAccount(stringOrNull(statusRecord.accountId))) {
        const error = new AppError("memory_pressure", "运行资源不足，任务已暂停。请稍后继续。", pickString(statusRecord.message));
        resourceStops.set(turn.turnId, error);
        void bridge.request("turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId }, 10_000)
          .catch(error => retries.failed(turn.userId, turn.threadId, turn.turnId, error, false));
      }
    }
    if (statusRecord.state === "exited") {
      const accountId = stringOrNull(statusRecord.accountId);
      for (const turn of turnWatchdog.activeForAccount(accountId)) {
        for (const [requestId, approval] of pendingApprovalTurns) {
          if (approval.accountId === turn.accountId && approval.threadId === turn.threadId && approval.turnId === turn.turnId) {
            pendingApprovalTurns.delete(requestId);
            pendingApprovalOwners.delete(requestId);
          }
        }
        console.error("[turn.watchdog.runtime_exited]", JSON.stringify({
          userId: turn.userId,
          accountId: turn.accountId,
          threadId: turn.threadId,
          turnId: turn.turnId,
          code: typeof statusRecord.code === "number" ? statusRecord.code : undefined,
          signal: typeof statusRecord.signal === "string" ? statusRecord.signal : undefined
        }));
        // Reuse the regular completion path: it marks unfinished live tool
        // items complete, clears the active guard and advances queued work.
        processBridgeNotification({
          method: "turn/completed",
          accountId: turn.accountId,
          params: {
            threadId: turn.threadId,
            turnId: turn.turnId,
            turn: { id: turn.turnId, status: "interrupted", error: { code: "runtime_terminated", message: `Codex 运行进程退出（信号 ${String(statusRecord.signal ?? "unknown")}，退出码 ${String(statusRecord.code ?? "unknown")}）。` } },
            runtimeExited: true
          }
        } as RpcEnvelope);
      }
    }
    broadcast(wss, { type: "codex.status", data: status });
  });

  wss.on("connection", (ws, request) => {
    const sessionUserId = sessionUserIdFromHeaders(request.headers as any);
    if (!sessionUserId) {
      ws.close(1008, "Authentication required.");
      return;
    }
    store.ensureUser(sessionUserId, sessionUserId);
    const userSocket = ws as UserWebSocket;
    userSocket.codexUserId = sessionUserId;
    userSocket.agentDeltas = new URL(request.url ?? "/ws", "http://localhost").searchParams.get("agent_deltas") === "1";
    userSocket.isAlive = true;
    ws.on("pong", () => {
      userSocket.isAlive = true;
    });

    send(ws, {
      type: "hello",
      ok: true,
      data: {
        pendingServerRequests: bridge.getPendingServerRequests().filter((pending) => {
          if (!isUserInputRequest(pending.method) && !isApprovalRequest(pending.method)) return false;
          const owner = ownerForEnvelope(pending as RpcEnvelope);
          if (owner !== sessionUserId) return false;
          pendingApprovalOwners.set(pending.id, owner);
          if (!pendingApprovalTurns.has(pending.id)) pendingApprovalTurns.set(pending.id, {
            userId: owner, accountId: notificationAccountId(pending as RpcEnvelope),
            threadId: notificationThreadId(pending as RpcEnvelope)!, turnId: notificationTurnId(pending as RpcEnvelope)
          });
          return true;
        }),
        liveState: liveStateFor(sessionUserId).snapshot(),
        turnRecoveries: retries.snapshot(sessionUserId),
        turnProgress: turnWatchdog.diagnosedForUser(sessionUserId)
          .map((turn) => watchdogProgressData(turn, watchdogState(turn)))
      }
    });

    ws.on("message", (raw) => {
      if (isDeletedWebUser(sessionUserId)) {
        ws.close(1008, "Account access revoked.");
        return;
      }
      void handleClientMessage(ws, bridge, rawCompactFilter, store, liveStateFor(sessionUserId), terminals, pendingApprovalOwners, pendingApprovalTurns, turnWatchdog, guards, sessionUserId, raw.toString("utf8"), startNextQueuedTurn, steerQueuedSubmission, (requestId) => {
        const pending = pendingApprovalTurns.get(requestId);
        if (pending) processBridgeNotification({ method: "serverRequest/resolved", accountId: pending.accountId, params: { threadId: pending.threadId, requestId } } as RpcEnvelope);
      }, browserService, (threadId, itemId) => sendToUser(wss, sessionUserId, {
        type: "question.answered", data: { threadId, itemId, answer: store.getQuestionAnswer(threadId, itemId, sessionUserId) }
      }), async (threadId, expectedTurnId) => {
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const before = turnWatchdog.forThread(sessionUserId, threadId);
        const revision = before?.revision;
        if (expectedTurnId && before && before.turnId !== expectedTurnId) throw new Error("当前轮次已变化，请重新核对批准请求。");
        const result = await bridge.request("thread/read", { threadId, includeTurns: false }, 10_000);
        const status = asRecord(asRecord(asRecord(result).thread).status);
        const requests = bridge.getPendingServerRequests().filter(pending => notificationThreadId(pending as RpcEnvelope) === threadId
          && ownerForEnvelope(pending as RpcEnvelope) === sessionUserId
          && (isApprovalRequest(pending.method) || isUserInputRequest(pending.method)));
        for (const pending of requests) {
          pendingApprovalOwners.set(pending.id, sessionUserId);
          pendingApprovalTurns.set(pending.id, { userId: sessionUserId,
            accountId: notificationAccountId(pending as RpcEnvelope) ?? before?.accountId ?? null,
            threadId, turnId: notificationTurnId(pending as RpcEnvelope) });
        }
        const tracked = turnWatchdog.forThread(sessionUserId, threadId);
        if (tracked !== before || tracked?.revision !== revision) throw new Error("核对期间轮次或运行状态已变化，请重新核对批准请求。");
        if (tracked && status.type) {
          const phase = pendingRequestPhase(requests, threadId, tracked.turnId) ?? phaseFromProbe(status.activeFlags);
          turnWatchdog.setPhase(sessionUserId, tracked.accountId, threadId, tracked.turnId, phase);
          sendTurnProgress(tracked, watchdogState(tracked), String(status.type));
        }
        return { threadId, turnId: tracked?.turnId ?? expectedTurnId, pendingServerRequests: requests,
          message: requests.some(pending => isApprovalRequest(pending.method)) ? "已重新取得待批准操作。"
            : phaseFromProbe(status.activeFlags) === "waiting_approval" ? "运行时仍报告等待批准，但未返回可操作的批准请求。不能据此判断或批准具体操作。若重新核对后仍无请求，可停止本轮，再发送继续指令；历史记录会保留。"
            : status.type ? "当前未发现待批准操作，已更新运行状态。" : "暂时无法确认运行状态，请稍后重新核对。" };
      });
    });
    ws.on("close", () => terminals.closeSocket(ws));
  });

  return wss;
}

/** The page offers “中断并继续” after 2 minutes; the server accepts a little earlier for clock skew. */
const stallContinueMinSilenceMs = 90_000;
function stallContinueDeclinedMessage(reason: string): string {
  switch (reason) {
    case "waiting_phase": return "这一轮正在等待批准、回答或子代理，不能中断并继续。";
    case "not_codex_thread": return "这个会话不支持自动续跑，请手动停止后发送“继续”。";
    case "user_stopped": return "这一轮已经在停止。";
    case "steered_input_pending": return "刚补充的消息还没被这一轮接收，中断会丢失它；请稍等或手动停止。";
    case "other_recovery": case "already_handling": return "号池正在处理这一轮的重试或续跑，请稍候。";
    case "not_active_turn": return "这一轮已经结束或已被新的轮次取代。";
    default: return "暂时无法中断并继续，请稍后再试或手动停止。";
  }
}

async function handleClientMessage(
  ws: WebSocket,
  bridge: CodexBridge,
  rawCompactFilter: RawCompactFilter,
  store: ProjectStore,
  liveState: LiveStateStore,
  terminals: TerminalSessions,
  pendingApprovalOwners: Map<number | string, string>,
  pendingApprovalTurns: Map<number | string, { userId: string; accountId: string | null; threadId: string; turnId: string | null }>,
  turnWatchdog: TurnWatchdog,
  guards: SocketRequestGuards,
  sessionUserId: string,
  raw: string,
  startNextQueuedTurn: (owner: string, threadId: string) => Promise<void>,
  steerQueuedSubmission: (owner: string, threadId: string, expectedTurnId: string, queuedSubmissionId: string) => Promise<unknown>,
  onServerRequestResolved: (requestId: number | string) => void,
  browserService?: BrowserService,
  onQuestionAnswered?: (threadId: string, itemId: string) => void,
  onApprovalSync?: (threadId: string, turnId: string | null) => Promise<unknown>
): Promise<void> {
  let message: SocketClientMessage;
  try {
    message = JSON.parse(raw) as SocketClientMessage;
  } catch {
    send(ws, { type: "error", ok: false, error: "Invalid JSON message." });
    return;
  }

  const requestId = message.requestId ?? randomUUID();
  try {
    switch (message.type) {
      case "approval.sync": {
        const threadId = pickString(message.threadId);
        assertThreadOwnedBy(store, threadId, sessionUserId);
        if (!onApprovalSync) throw new Error("批准核对服务尚未就绪。");
        const data = await onApprovalSync(threadId, stringOrNull(message.turnId));
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }
      case "turn.recovery.check":
      case "turn.recovery.continue": {
        const threadId = pickString(message.threadId);
        assertThreadOwnedBy(store, threadId, sessionUserId);
        if (!guards.retries) throw new AppError("recovery_unavailable", "恢复服务尚未就绪。");
        const data = await runTurnRecovery({ bridge, store, retries: guards.retries, guards, userId: sessionUserId,
          threadId, turnId: pickString(message.turnId), errorAt: typeof message.errorAt === "string" ? message.errorAt : undefined,
          historicalError: message.historicalError,
          requestId, action: message.type === "turn.recovery.check" ? "check" : "continue", toolsReviewed: message.toolsReviewed === true,
          beforeContinue: () => assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, threadId),
          accepted: value => rememberAcceptedTurn(guards, threadId, requestId, value) });
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }
      case "turn.retry.cancel":
      case "turn.retry.now":
      case "turn.error.dismiss": {
        const threadId = pickString(message.threadId);
        assertThreadOwnedBy(store, threadId, sessionUserId);
        if (message.type === "turn.retry.now") guards.retries?.retryNow(sessionUserId, threadId);
        else guards.retries?.cancel(sessionUserId, threadId, message.type === "turn.error.dismiss", pickString(message.turnId) || undefined);
        send(ws, { type: "ack", requestId, ok: true });
        if (message.type === "turn.retry.cancel") setTimeout(() => void startNextQueuedTurn(sessionUserId, threadId), 0);
        break;
      }
      case "transport.ping": {
        send(ws, { type: "transport.pong", ok: true });
        break;
      }
      case "live.state": {
        send(ws, { type: "live.state", requestId, ok: true, data: liveState.snapshot() });
        break;
      }

      case "thread.start": {
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const question = pickString(message.prompt).trim();
        const sideChatId = pickString(message.sideChatId);
        const storedSide = sideChatId ? store.sideChats.byId(sideChatId, sessionUserId) : null;
        const side = storedSide ? await reconcileSideChat(bridge, store, storedSide) : null;
        if (sideChatId && !side) throw new SideChatError("侧边会话已关闭或不可访问。", 403);
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, side?.parentThreadId);
        const prompt = side ? `请结合主会话上下文，基于下面选中的文字回答问题。\n\n选中文字：\n${side.selectedText}\n\n用户问题：\n${question}` : question;
        if (!question) {
          throw new Error("Prompt is required.");
        }
        const requestedModel = pickString(message.model).trim();
        const defaultModel = side ? project.defaultModel : newConversationDefaults.model;
        const model = effectiveRuntimeModel(bridge, sessionUserId, requestedModel || defaultModel);
        const defaultEffort = !side && (requestedModel || defaultModel) === newConversationDefaults.model
          ? newConversationDefaults.reasoningEffort
          : project.defaultReasoningEffort;
        const reasoningEffort = pickReasoningEffort(message.reasoningEffort, defaultEffort);
        const requestedContextConfig = !threadContextFeatureEnabled || message.contextConfig === undefined
          ? null
          : resolveThreadContextConfig("", threadStartContextConfigSchema.parse(message.contextConfig));
        const requestedContextPin = threadContextFeatureEnabled
          ? pickString(message.contextPin).trim().slice(0, 16_000)
          : "";
        const data = await runDedupedPrompt(
          guards,
          sessionUserId,
          requestId,
          sideChatId ? `new-side-thread:${sideChatId}` : `new-thread:${project.id}`,
          prompt,
          model,
          reasoningEffort,
          async () => {
            if (sideChatId) store.sideChats.begin(sideChatId, sessionUserId, project.id, requestId, question, null, pickString(message.sideChatModelProfileId));
            assertRuntimeModel(bridge, sessionUserId, {model});
            const browserMcp = browserService ? mintBrowserMcpConfig(sessionUserId, project.id) : null;
            const startParams = {
              ...(isReclaudeModel(model) ? { userId: sessionUserId, projectId: project.id } : {}),
              ...requestedServiceTier(message.serviceTier),
              cwd: project.rootPath,
              model,
              approvalPolicy: pickString(message.approvalPolicy, project.defaultApprovalPolicy),
              sandbox: pickString(message.sandbox, project.defaultSandbox),
              threadSource: "user",
              config: {
                ...browserMcp?.config,
                ...threadContextConfigOverrides(requestedContextConfig),
                ...await scopedHookTrustConfig(bridge, store, sessionUserId, project)
              },
              developerInstructions: contextPinDeveloperInstructions(requestedContextPin)
            };
            const allowedAccountId = allowedAccountForUser(sessionUserId);
            // Fork on the parent's account so native history (including
            // compacted context) is inherited without copying it into a prompt.
            // Defer its goal until we can clear the child's copy below.
            const thread = side
              ? await forkSideChatContext(bridge, store, sessionUserId, project.id, side.parentThreadId, startParams, reasoningEffort)
              : allowedAccountId && isAccountPoolBridge(bridge)
                ? await bridge.startThreadOnAccount(allowedAccountId, startParams)
                : await bridge.request("thread/start", startParams);
            const threadId = (thread as { thread?: { id?: string } }).thread?.id;
            if (!threadId) {
              throw new Error("Codex did not return a thread id.");
            }
            store.registerThreadOwner({
              threadId,
              userId: sessionUserId,
              projectId: project.id,
              rootPath: project.rootPath,
              model,
              reasoningEffort
            });
            // A side question inherits context, not the parent's autonomous
            // task. Never resume that goal after answering the side question.
            if (side) {
              try { await bridge.request("thread/goal/clear", { threadId, origin: "automatic" }); }
              catch (error) {
                // Keep the question retryable without exposing a child that
                // might still carry the parent's goal to a later turn/start.
                store.softDeleteThread(threadId, sessionUserId, project.id);
                throw error;
              }
            }
            if (sideChatId && !store.sideChats.attach(sideChatId, sessionUserId, requestId, threadId)) {
              await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, null);
              throw new SideChatError("侧边会话已关闭，本次创建已取消。");
            }
            store.setThreadExecutionSettings(threadId, sessionUserId,
              pickSandbox(message.sandbox, project.defaultSandbox), pickApprovalPolicy(message.approvalPolicy, project.defaultApprovalPolicy));
            rememberThreadTier(store, threadId, sessionUserId, message.serviceTier);
            if (browserMcp?.bindingId) bindBrowserMcpThread(browserMcp.bindingId, threadId, store);
            if (requestedContextConfig) {
              store.setThreadContextConfig(threadId, sessionUserId, {
                profile: requestedContextConfig.profile,
                contextWindow: requestedContextConfig.contextWindow,
                compactTokenLimit: requestedContextConfig.compactTokenLimit,
                scope: requestedContextConfig.scope
              });
            }
            if (requestedContextPin) {
              store.setThreadContextPin(threadId, sessionUserId, requestedContextPin);
            }
            const autoTitle = titleFromFirstPrompt(prompt);
            store.updateThreadDisplayName(threadId, sessionUserId, autoTitle);
            const createdThread = (thread as { thread?: { name?: string; title?: string } }).thread;
            if (createdThread) {
              createdThread.name = autoTitle;
              createdThread.title = autoTitle;
            }
            // Native title persistence must never delay the first answer.
            void bridge.request("thread/name/set", { threadId, name: autoTitle }).catch((error) => {
              console.warn("Native Codex automatic thread title failed", error);
            });
            const turnParams = {
              ...requestedTurnServiceTier(message.serviceTier),
              threadId,
              input: await promptInput(bridge, threadId, project.rootPath, prompt, message.skillNames, message.documentReference),
              collaborationMode: requestedCollaborationMode(message.collaborationMode ?? (side ? "default" : undefined), model, reasoningEffort),
              cwd: project.rootPath,
              approvalPolicy: pickString(message.approvalPolicy, project.defaultApprovalPolicy),
              sandboxPolicy: sandboxPolicy(project, pickSandbox(message.sandbox, project.defaultSandbox)),
              model,
              effort: reasoningEffort,
              config: {
                ...threadTurnContextConfigOverrides(requestedContextConfig),
                ...await scopedHookTrustConfig(bridge, store, sessionUserId, project, threadId)
              }
            };
            if (sideChatId && store.sideChats.byId(sideChatId, sessionUserId)?.status === "closing") {
              await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, null);
              throw new SideChatError("侧边会话已关闭，本次提问已取消。");
            }
            guards.retries?.watch(sessionUserId, threadId, turnParams);
            let turn: unknown;
            try { turn = await bridge.request("turn/start", turnParams); }
            catch (error) {
              if (sideChatId && store.sideChats.byId(sideChatId, sessionUserId)?.status === "closing") {
                await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, null);
                throw error;
              }
              guards.retries?.failed(sessionUserId, threadId, `pending:${requestId}`, error, true, false);
              if (AppError.from(error).retryable && guards.retries?.pending(threadId)) return { thread, queuedForRetry: true };
              throw error;
            }
            rememberAcceptedTurn(guards, threadId, requestId, turn);
            if (sideChatId && !store.sideChats.accepted(sideChatId, sessionUserId, requestId, turnIdFromStartResult(turn))) {
              await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, turnIdFromStartResult(turn));
              throw new SideChatError("侧边会话已关闭，本次提问已停止。");
            }
            store.touchThreadOwner(threadId);
            return { thread, turn };
          }
        );
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }

      case "turn.start": {
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, pickString(message.threadId));
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        let threadId = pickString(message.threadId);
        const prompt = pickString(message.prompt).trim();
        if (!threadId || !prompt) {
          throw new Error("threadId and prompt are required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId, project.id, isUserWorkspaceProject(project, sessionUserId));
        let owner = store.getThreadOwner(threadId);
        const ownerProject = owner ? store.getProject(owner.projectId, sessionUserId) : null;
        const modelDefaults = ownerProject ?? project;
        const sideChatId = pickString(message.sideChatId);
        const boundSide = store.sideChats.forThread(threadId);
        if (boundSide && boundSide.id !== sideChatId) throw new SideChatError("请从主会话的侧边栏继续此会话。", 403);
        if (boundSide) await reconcileSideChat(bridge, store, boundSide);
        const previousModel = owner?.modelOverride ?? modelDefaults.defaultModel;
        const previousEffort = owner?.reasoningEffortOverride ?? modelDefaults.defaultReasoningEffort;
        const model = effectiveRuntimeModel(bridge,sessionUserId,boundSide ? pickString(message.model, previousModel).trim() || previousModel : previousModel);
        const reasoningEffort = boundSide ? pickReasoningEffort(message.reasoningEffort, previousEffort) : previousEffort;
        const crossRuntime=!!boundSide&&!!getClaudeService(bridge)?.owns(threadId)!==isReclaudeModel(model);
        if (boundSide && !crossRuntime && !isReclaudeModel(model) && isAccountPoolBridge(bridge)) {
          await bridge.resolveThreadAccount(threadId);
          if (!bridge.canThreadUseModel(threadId, model)) throw new SideChatError('所选模型不属于侧边会话供应商。请先在主会话创建跨供应商分支，再使用侧边提问。');
        }
        const savedExecution = store.getThreadExecutionSettings(threadId, sessionUserId);
        const executionSandbox = pickSandbox(message.sandbox, savedExecution?.sandbox ?? modelDefaults.defaultSandbox);
        const executionApproval = pickApprovalPolicy(message.approvalPolicy, savedExecution?.approvalPolicy ?? modelDefaults.defaultApprovalPolicy);
        const data = await runDedupedPrompt(
          guards,
          sessionUserId,
          requestId,
          `thread:${threadId}`,
          prompt,
          model,
          reasoningEffort,
          async () => {
            assertNoActiveTurn(guards, threadId);
            if (sideChatId) store.sideChats.begin(sideChatId, sessionUserId, owner?.projectId ?? project.id, requestId, prompt, threadId, pickString(message.sideChatModelProfileId));
            assertRuntimeModel(bridge,sessionUserId,{model},crossRuntime?undefined:threadId);
            let switchedThread:unknown;
            if(crossRuntime){
              const transfers=getRuntimeHistoryTransfer(bridge,store);
              if(!transfers)throw new SideChatError("跨引擎侧边会话尚未配置。");
              const previousThreadId=threadId;
              const migrated=await transfers.migrate({operationId:randomUUID(),sourceThreadId:threadId,userId:sessionUserId,projectId:owner?.projectId??project.id,targetModel:model}) as {threadId:string};
              threadId=migrated.threadId;
              if(!store.sideChats.retarget(sideChatId,sessionUserId,requestId,threadId)){
                await settleClosedSideChat(bridge,store,sideChatId,sessionUserId,threadId,null);
                throw new SideChatError("侧边会话已关闭，本次切换已取消。");
              }
              message.threadId=threadId;
              store.softDeleteThread(previousThreadId,sessionUserId,project.id);
              owner=store.getThreadOwner(threadId);
              switchedThread=await bridge.request("thread/read",{threadId,includeTurns:false});
            }
            guards.retries?.cancel(sessionUserId, threadId);
            guards.startingThreads.add(threadId);
            try {
              const contextConfig = store.getThreadContextConfig(threadId, sessionUserId)
                ?? defaultThreadContextConfig(threadId);
              const contextUsage = await readThreadContextUsage(threadId, contextConfig);
              await prepareDisconnectedThreadRetry(bridge, guards.disconnectedThreads, threadId);
              await bridge.request("thread/resume", {
                ...requestedServiceTier(message.serviceTier),
                threadId,
                // Re-sending an edited prompt must not hydrate a large legacy
                // history into the shared Node heap. The UI reads bounded pages.
                excludeTurns: true,
                cwd: project.rootPath,
                model,
                approvalPolicy: executionApproval,
                sandbox: executionSandbox,
                config: {
                  ...(browserService ? mintBrowserMcpConfig(sessionUserId, owner?.projectId ?? project.id, threadId).config : {}),
                  ...threadContextConfigOverrides(contextConfig, contextWindowMeasuredForConfig(contextConfig, contextUsage)),
                  ...await scopedHookTrustConfig(bridge, store, sessionUserId, project, threadId)
                },
                developerInstructions: threadContextFeatureEnabled
                  ? contextPinDeveloperInstructions(store.getThreadContextPin(threadId, sessionUserId)?.text ?? "")
                  : undefined
              }, 30_000);
              store.setThreadExecutionSettings(threadId, sessionUserId, executionSandbox, executionApproval);
              rememberThreadTier(store, threadId, sessionUserId, message.serviceTier);
              const turnParams = {
                ...requestedTurnServiceTier(message.serviceTier),
                threadId,
                input: await promptInput(bridge, threadId, project.rootPath, prompt, message.skillNames, message.documentReference),
                collaborationMode: requestedCollaborationMode(message.collaborationMode ?? (boundSide?"default":undefined), model, reasoningEffort),
                cwd: project.rootPath,
                approvalPolicy: executionApproval,
                sandboxPolicy: sandboxPolicy(project, executionSandbox),
                model,
                effort: reasoningEffort,
                config: {
                  ...threadTurnContextConfigOverrides(contextConfig, contextWindowMeasuredForConfig(contextConfig, contextUsage)),
                  ...await scopedHookTrustConfig(bridge, store, sessionUserId, project, threadId)
                }
              };
              guards.retries?.watch(sessionUserId, threadId, turnParams);
              if (sideChatId && store.sideChats.byId(sideChatId, sessionUserId)?.status === "closing") {
                await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, null);
                throw new SideChatError("侧边会话已关闭，本次提问已取消。");
              }
              const turn = await bridge.request("turn/start", turnParams, 30_000);
              rememberAcceptedTurn(guards, threadId, requestId, turn);
              if (sideChatId && !store.sideChats.accepted(sideChatId, sessionUserId, requestId, turnIdFromStartResult(turn))) {
                await settleClosedSideChat(bridge, store, sideChatId, sessionUserId, threadId, turnIdFromStartResult(turn));
                throw new SideChatError("侧边会话已关闭，本次提问已停止。");
              }
              if (boundSide || !owner?.modelOverride || !owner.reasoningEffortOverride) {
                store.setThreadModelConfig(threadId, sessionUserId, model, reasoningEffort);
              }
              store.touchThreadOwner(threadId);
              return { turn, ...(switchedThread?{thread:switchedThread}:{}) };
            } finally {
              guards.startingThreads.delete(threadId);
            }
          }
        );
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }

      case "turn.steer": {
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, pickString(message.threadId));
        const threadId = pickString(message.threadId);
        const expectedTurnId = pickString(message.expectedTurnId);
        const prompt = pickString(message.prompt).trim();
        if (!threadId || !expectedTurnId || !prompt) {
          throw new Error("threadId, expectedTurnId, and prompt are required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const result = await runDedupedPrompt(
          guards,
          sessionUserId,
          requestId,
          `steer:${threadId}`,
          prompt,
          "steer",
          "",
          async () => {
            guards.fastRetry?.userInput(threadId, expectedTurnId);
            const value = await bridge.request("turn/steer", {
              threadId,
              expectedTurnId,
              ...(getClaudeService(bridge)?.owns(threadId)?{clientUserMessageId:requestId}:{}),
              input: await promptInput(bridge, threadId, store.getThreadOwner(threadId)?.rootPath ?? "", prompt, message.skillNames, message.documentReference)
            });
            store.touchThreadOwner(threadId);
            return value;
          }
        );
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "turn.queue.add": {
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, pickString(message.threadId));
        const threadId = pickString(message.threadId);
        const prompt = pickString(message.prompt).trim();
        if (!threadId || !prompt) throw new Error("threadId and prompt are required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        guards.retries?.cancel(sessionUserId, threadId);
        if (message.sandbox !== undefined || message.approvalPolicy !== undefined) {
          const owner = store.getThreadOwner(threadId)!;
          const project = store.getProject(owner.projectId, sessionUserId);
          if (!project) throw new Error("Queued thread project is no longer available.");
          const saved = store.getThreadExecutionSettings(threadId, sessionUserId);
          store.setThreadExecutionSettings(threadId, sessionUserId,
            pickSandbox(message.sandbox, saved?.sandbox ?? project.defaultSandbox),
            pickApprovalPolicy(message.approvalPolicy, saved?.approvalPolicy ?? project.defaultApprovalPolicy));
        }
        const execution = executionSettingsOverrides(store.getThreadExecutionSettings(threadId, sessionUserId));
        if (execution) {
          const root = store.getThreadOwner(threadId)!.rootPath;
          // Native queue/add can start immediately while idle, so policy must
          // be restored before enqueueing, not only in queue/start's callback.
          await resumeThreadIfUnloaded(bridge, threadId, root, browserMcpForThread(threadId), execution);
        }
        const result = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          async () => {
            const tier = requestedServiceTier(message.serviceTier);
            rememberThreadTier(store, threadId, sessionUserId, message.serviceTier);
            if (message.serviceTier !== undefined) {
              // Updates subsequent turns only, never the generation in flight.
              await bridge.request("thread/settings/update", { threadId, ...tier });
            }
            return bridge.request("thread/queue/add", { threadId, input: await promptInput(bridge, threadId, store.getThreadOwner(threadId)?.rootPath ?? "", prompt, message.skillNames, message.documentReference), clientUserMessageId: requestId });
          },
          { serializeKey: `queue:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: result });
        setTimeout(() => void startNextQueuedTurn(sessionUserId, threadId), 0);
        break;
      }

      case "turn.queue.list": {
        const threadId = pickString(message.threadId);
        if (!threadId) throw new Error("threadId is required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const result = await bridge.request("thread/queue/list", { threadId, limit: 100 });
        send(ws, { type: "ack", requestId, ok: true, data: { threadId, ...asRecord(result) } });
        break;
      }

      case "turn.queue.delete": {
        const threadId = pickString(message.threadId);
        const queuedSubmissionId = pickString(message.queuedSubmissionId);
        if (!threadId || !queuedSubmissionId) throw new Error("threadId and queuedSubmissionId are required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const result = await bridge.request("thread/queue/delete", { threadId, queuedSubmissionId });
        send(ws, { type: "ack", requestId, ok: true, data: { threadId, ...asRecord(result) } });
        break;
      }

      case "turn.queue.update": {
        const threadId = pickString(message.threadId);
        const queuedSubmissionId = pickString(message.queuedSubmissionId);
        const prompt = pickString(message.prompt).trim();
        if (!threadId || !queuedSubmissionId || !prompt) throw new Error("threadId, queuedSubmissionId and prompt are required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const skillNames = Array.isArray(message.skillNames) ? message.skillNames : skillNamesFromPrompt(prompt);
        const skillPrefix = Array.isArray(message.skillNames) ? prompt.match(/^((?:\$[a-z][a-z0-9:_-]*(?:[ \t]+|\r?\n)?)+)/)?.[0] ?? "" : "";
        const promptBody = skillPrefix && skillNamesFromPrompt(skillPrefix).every((name) => skillNames.includes(name))
          ? prompt.slice(skillPrefix.length).trimStart()
          : prompt;
        const queuedState = asRecord(await bridge.request("thread/queue/list", { threadId, limit: 100 }));
        const queuedItems = Array.isArray(queuedState.data) ? queuedState.data.map(asRecord) : [];
        const queuedItem = queuedItems.find((item) => item.id === queuedSubmissionId);
        if (!queuedItem) throw new Error("排队中的消息暂时无法读取，请刷新队列后重试编辑。");
        const documentReference = documentReferenceFromInput(queuedItem?.input);
        const result = await bridge.request("thread/queue/update", { threadId, queuedSubmissionId, input: await promptInput(bridge, threadId, store.getThreadOwner(threadId)?.rootPath ?? "", promptBody, skillNames, documentReference) });
        send(ws, { type: "ack", requestId, ok: true, data: { threadId, ...asRecord(result) } });
        break;
      }

      case "turn.queue.steer": {
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, pickString(message.threadId));
        const threadId = pickString(message.threadId);
        const expectedTurnId = pickString(message.expectedTurnId);
        const queuedSubmissionId = pickString(message.queuedSubmissionId);
        if (!threadId || !expectedTurnId || !queuedSubmissionId) throw new Error("threadId, expectedTurnId and queuedSubmissionId are required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        guards.fastRetry?.userInput(threadId, expectedTurnId);
        const result = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          () => steerQueuedSubmission(sessionUserId, threadId, expectedTurnId, queuedSubmissionId),
          { serializeKey: `queue:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: { threadId, ...asRecord(result) } });
        break;
      }

      case "turn.interrupt": {
        const threadId = pickString(message.threadId);
        const turnId = pickString(message.turnId);
        if (!threadId || !turnId) {
          throw new Error("threadId and turnId are required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId);
        guards.retries?.cancel(sessionUserId, threadId);
        guards.fastRetry?.userStop(threadId, turnId);
        const result = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          async () => {
            let goalPaused = false;
            try {
              const goalResponse = await bridge.request("thread/goal/get", { threadId }) as {
                goal?: { status?: string } | null;
              };
              if (goalResponse.goal?.status === "active") {
                await bridge.request("thread/goal/set", { threadId, status: "paused" });
                goalPaused = true;
              }
            } catch {
              // Goal support is optional. A goal lookup failure must never stop
              // the user from interrupting the currently running turn.
            }
            guards.retries?.requestStop(sessionUserId, threadId, turnId);
            const interrupt = await bridge.request("turn/interrupt", { threadId, turnId });
            return { interrupt, goalPaused };
          },
          { serializeKey: `thread:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      // “中断并继续”: the page saw no streamed output for minutes and no running tool. Same hand-over as
      // the watchdog's automatic continuation, on the user's request (capacityFastRetry.ts stallContinue).
      case "turn.stall.continue": {
        const threadId = pickString(message.threadId);
        const turnId = pickString(message.turnId);
        if (!threadId || !turnId) throw new Error("threadId and turnId are required.");
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const result = await guards.requestDeduper.run({ userId: sessionUserId, requestId }, async () => {
          const turn = turnWatchdog.forThread(sessionUserId, threadId);
          if (!turn || turn.turnId !== turnId) throw new AppError("stall_continue_unavailable", "这一轮已经结束或已被新的轮次取代，无需中断并继续。");
          const silentForMs = Math.max(0, Date.now() - turn.lastProgressAt);
          if (silentForMs < stallContinueMinSilenceMs) throw new AppError("stall_continue_unavailable", "这一轮刚刚还有进展，暂不需要中断并继续。");
          if (!guards.fastRetry) throw new AppError("stall_continue_unavailable", "续跑服务尚未就绪，请稍后再试或手动停止。");
          const declined = guards.fastRetry.stallContinue(turn, "user", silentForMs, error => {
            console.warn("[turn.stall_continue.interrupt_failed]", JSON.stringify({ userId: sessionUserId, threadId, turnId, error: error instanceof Error ? error.message : String(error) }));
          });
          if (declined) throw new AppError("stall_continue_unavailable", stallContinueDeclinedMessage(declined));
          return { threadId, turnId, silentForMs };
        }, { serializeKey: `thread:${threadId}` });
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "goal.clear": {
        const threadId = pickString(message.threadId);
        if (!threadId) {
          throw new Error("threadId is required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const result = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          async () => {
            const activeTurnId = guards.activeTurnsByThread.get(threadId);
            if (activeTurnId && !activeTurnId.startsWith("pending:")) {
              try {
                guards.fastRetry?.userStop(threadId, activeTurnId);
                guards.retries?.requestStop(sessionUserId, threadId, activeTurnId);
                await bridge.request("turn/interrupt", { threadId, turnId: activeTurnId });
              } catch {
                // Clearing the goal is the safety-critical action. Continue if
                // the turn already completed before the interrupt arrived.
              }
            }
            return bridge.request("thread/goal/clear", { threadId });
          },
          { serializeKey: `thread:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "goal.get": {
        const threadId = pickString(message.threadId);
        if (!threadId) throw new Error("threadId is required.");
        const data = await getOwnedThreadGoal({ bridge, store, userId: sessionUserId, threadId });
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }

      case "goal.set": {
        const threadId = pickString(message.threadId);
        const objective = typeof message.objective === "string" ? message.objective.trim() : undefined;
        if (!threadId || (objective !== undefined && !objective)) {
          throw new Error("threadId is required, and objective must not be empty when provided.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const status = pickString(message.status, "active");
        if (status === "active") await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, threadId);
        if (status !== "active" && status !== "paused" && status !== "blocked" && status !== "usageLimited" && status !== "budgetLimited" && status !== "complete") {
          throw new Error("Invalid Goal status.");
        }
        const tokenBudget = typeof message.tokenBudget === "number" && Number.isInteger(message.tokenBudget)
          ? message.tokenBudget
          : null;
        const data = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          () => setGoalAndStartIfIdle({
            bridge,
            store,
            registry: guards,
            userId: sessionUserId,
            threadId,
            objective,
            status,
            tokenBudget,
            requestId,
            rememberAcceptedTurn: (acceptedThreadId, acceptedRequestId, result) => rememberAcceptedTurn(guards, acceptedThreadId, acceptedRequestId, result)
          }),
          { serializeKey: `thread:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: { threadId, ...asRecord(data) } });
        break;
      }

      case "thread.compact": {
        await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, pickString(message.threadId));
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const threadId = pickString(message.threadId);
        if (!threadId) {
          throw new Error("threadId is required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId, project.id, isUserWorkspaceProject(project, sessionUserId));
        const result = await guards.requestDeduper.run(
          { userId: sessionUserId, requestId },
          async () => {
            rawCompactFilter.markRequested(threadId);
            try {
              const value = await bridge.request("thread/compact/start", { threadId }, compactTimeoutMs());
              store.touchThreadOwner(threadId);
              return value;
            } catch (error) {
              rawCompactFilter.clear(threadId);
              throw error;
            }
          },
          { serializeKey: `thread:${threadId}` }
        );
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "thread.rename": {
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const threadId = pickString(message.threadId);
        const name = pickString(message.name).trim();
        if (!threadId || !name) {
          throw new Error("threadId and name are required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId, project.id, isUserWorkspaceProject(project, sessionUserId));
        // Persist the web title first; the bridge routes the native Codex
        // update to this thread's pinned account in the background.
        const result = store.updateThreadDisplayName(threadId, sessionUserId, name);
        if (!result) {
          throw new Error("Thread presentation could not be updated.");
        }
        store.touchThreadOwner(threadId);
        send(ws, { type: "ack", requestId, ok: true, data: result });
        void bridge.request("thread/name/set", { threadId, name }).catch((error) => {
          console.warn("Native Codex thread rename failed after local title was saved", error);
        });
        break;
      }

      case "thread.shellCommand": {
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const threadId = pickString(message.threadId);
        const command = pickString(message.command).trim();
        if (!threadId || !command) {
          throw new Error("threadId and command are required.");
        }
        assertThreadOwnedBy(store, threadId, sessionUserId, project.id, isUserWorkspaceProject(project, sessionUserId));
        const result = await bridge.request("thread/shellCommand", { threadId, command }, 180_000);
        store.touchThreadOwner(threadId);
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "command.exec": {
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const command = commandSchema.parse(message.command);
        const processId = pickString(message.processId, `cmd-${randomUUID()}`);
        const tty = pickBoolean(message.tty, true);
        const disableTimeout = pickBoolean(message.disableTimeout, false);
        const result = await terminals.execute(processId, sessionUserId, ws,
          {
            command: terminalCommand(command),
            processId,
            tty,
            streamStdin: true,
            streamStdoutStderr: true,
            disableTimeout,
            timeoutMs: disableTimeout ? undefined : 120_000,
            // A browser must not override its owned project's filesystem boundary.
            cwd: project.rootPath,
            ...(tty ? { size: message.size ?? { cols: 100, rows: 28 } } : {}),
            sandboxPolicy: sandboxPolicy(project, pickSandbox(message.sandbox, project.defaultSandbox))
          },
          disableTimeout ? 86_400_000 : 180_000
        );
        send(ws, { type: "ack", requestId, ok: true, data: { processId, result } });
        break;
      }

      case "command.write": {
        const processId = pickString(message.processId);
        const data = pickString(message.data);
        if (!processId) {
          throw new Error("processId is required.");
        }
        const result = await terminals.control(processId, sessionUserId, ws, "command/exec/write", { deltaBase64: Buffer.from(data, "utf8").toString("base64") });
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "command.resize": {
        const processId = pickString(message.processId);
        if (!processId) {
          throw new Error("Process is not visible for this logged-in user.");
        }
        const size = message.size as { cols?: unknown; rows?: unknown } | undefined;
        const cols = Number(size?.cols);
        const rows = Number(size?.rows);
        if (!Number.isInteger(cols) || cols < 20 || cols > 400 || !Number.isInteger(rows) || rows < 5 || rows > 200) {
          throw new Error("Invalid terminal size.");
        }
        const result = await terminals.control(processId, sessionUserId, ws, "command/exec/resize", { size: { cols, rows } });
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "command.terminate": {
        const processId = pickString(message.processId);
        if (!processId) {
          throw new Error("processId is required.");
        }
        const result = await terminals.terminate(processId, sessionUserId, ws);
        send(ws, { type: "ack", requestId, ok: true, data: result });
        break;
      }

      case "question.respond": {
        const threadId = pickString(message.threadId), itemId = pickString(message.itemId);
        assertThreadOwnedBy(store, threadId, sessionUserId);
        const project = getProjectOrThrow(store, message.projectId, sessionUserId);
        const owner = store.getThreadOwner(threadId)!;
        if (!itemId || owner.projectId !== project.id) throw new Error("答案与当前会话不匹配，请刷新会话。");
        const data = await guards.requestDeduper.run({ userId: sessionUserId, requestId }, async () => {
          const question = await questionToolOutput(store, threadId, itemId, message.answers);
          const saved = store.getQuestionAnswer(threadId, itemId, sessionUserId);
          if (saved !== null) {
            if (JSON.stringify(saved) !== JSON.stringify(question.answers)) throw new Error("该问题已经回答，请刷新会话。");
            return { alreadyAnswered: true };
          }
          // A native request always owns its reply, including nonblocking input.
          if (bridge.getPendingServerRequests().some(pending => isUserInputRequest(pending.method)
            && asRecord(pending.params).threadId === threadId && asRecord(pending.params).itemId === itemId)) {
            throw new Error("该问题已同步为原生提问，请刷新会话后再回答。");
          }
          await assertTrackedUserQuotaAvailable(bridge, store, sessionUserId, threadId);
          const execution = executionSettingsOverrides(store.getThreadExecutionSettings(threadId, sessionUserId));
          await resumeThreadIfUnloaded(bridge, threadId, owner.rootPath, browserMcpForThread(threadId), execution);
          const params = { threadId, input: [], toolOutput: question.toolOutput,
            model: owner.modelOverride ?? project.defaultModel,
            effort: owner.reasoningEffortOverride ?? project.defaultReasoningEffort };
          const turn = await bridge.request("turn/start", params, 30_000);
          guards.retries?.watch(sessionUserId, threadId, params);
          rememberAcceptedTurn(guards, threadId, requestId, turn);
          store.recordQuestionAnswer(threadId, itemId, sessionUserId, question.answers);
          return { accepted: true };
        }, { serializeKey: "question:" + threadId + ":" + itemId });
        onQuestionAnswered?.(threadId, itemId);
        send(ws, { type: "ack", requestId, ok: true, data });
        break;
      }

      case "userInput.respond":
      case "approval.respond": {
        const responseId = message.codexRequestId as number | string | undefined;
        if (responseId === undefined) {
          throw new Error("codexRequestId is required.");
        }
        if (pendingApprovalOwners.get(responseId) !== sessionUserId) {
          throw new Error("该请求已结束或不属于当前登录用户，请刷新会话。");
        }
        const pending = bridge.getPendingServerRequests().find(request => request.id === responseId);
        if (!pending || isUserInputRequest(pending.method) !== (message.type === "userInput.respond")) {
          throw new Error("该请求已结束或回答方式不匹配，请刷新会话。");
        }
        if (message.type === "userInput.respond" && message.threadId !== notificationThreadId(pending as RpcEnvelope)) {
          throw new Error("答案与当前会话不匹配，请刷新会话。");
        }
        if (message.type === "approval.respond" && (!isApprovalRequest(pending.method)
          || (message.threadId !== undefined && message.threadId !== notificationThreadId(pending as RpcEnvelope)))) {
          throw new Error("批准请求与当前会话不匹配，请重新核对批准请求。");
        }
        const result = message.type === "userInput.respond" ? validateUserInputResponse(pending.params, message.result)
          : approvalResponse({ ...pending, params: asRecord(pending.params) } as ApprovalRequest, message.result);
        bridge.respondToServerRequest(responseId, result);
        if (message.type === "userInput.respond") {
          const params = asRecord(pending.params);
          store.recordQuestionAnswer(pickString(params.threadId), pickString(params.itemId), sessionUserId, result);
          onQuestionAnswered?.(pickString(params.threadId), pickString(params.itemId));
        }
        onServerRequestResolved(responseId);
        send(ws, { type: "ack", requestId, ok: true });
        break;
      }

      default:
        throw new Error(`Unsupported socket message type: ${message.type}`);
    }
  } catch (error) {
    const sideChatId = pickString(message.sideChatId);
    if (sideChatId) {
      const side = store.sideChats.byId(sideChatId, sessionUserId);
      if (side?.status === "closing" && !side.threadId) store.sideChats.forget(side);
      else store.sideChats.failed(sideChatId, sessionUserId, requestId, error);
    }
    const applicationError = AppError.from(error);
    const threadId = pickString(message.threadId);
    if (message.type === "turn.start" && threadId && store.getThreadOwner(threadId)?.userId === sessionUserId && !guards.activeTurnsByThread.has(threadId)) {
      guards.retries?.failed(sessionUserId, threadId, `pending:${requestId}`, applicationError, true, false);
      if (applicationError.retryable && guards.retries?.pending(threadId)) {
        send(ws, { type: "ack", requestId, ok: true, data: { queuedForRetry: true } }); return;
      }
    }
    console.error("[socket.ack.error]", JSON.stringify({
      userId: sessionUserId,
      type: message.type,
      requestId,
      threadId: message.threadId,
      error: error instanceof Error ? error.message : String(error)
    }));
    send(ws, {
      type: "ack",
      requestId,
      ok: false,
      error: applicationError.toPublic().originalMessage,
      data: { appError: applicationError.toPublic() }
    });
  }
}
