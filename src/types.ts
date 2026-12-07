import type { RuntimeModelMetadata } from "../shared/agentRuntime";
import type { ThreadAccountSwitch, ThreadAccountTag } from "../shared/threadAccount";
import type { ApprovalPolicy, LiveReasoningMessage, ReasoningEffort, SandboxMode, ThreadContextConfig, ThreadContextPin, ThreadContextProfile, ThreadContextScope } from "../shared/apiTypes";
export type { ApprovalPolicy, DirectoryEntry, DirectoryListResponse, LiveReasoningMessage, LocalSendSettings, Project, ReasoningEffort, SandboxMode, ThreadContextConfig, ThreadContextPin, ThreadContextProfile, ThreadContextScope, UserProfile } from "../shared/apiTypes";

export interface ModelProfile extends RuntimeModelMetadata {
  id: string;
  label: string;
  model: string;
  effort: ReasoningEffort;
  displayName?: string;
  priority?: number;
  ultrafastAccounts?: string[];
}

export interface CodexRateLimitWindow {
  usedPercent: number | null;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface CodexRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  credits: { hasCredits: boolean | null; unlimited: boolean | null; balance: string | null } | null;
  individualLimit: { limit: string | null; used: string | null; remainingPercent: number | null; resetsAt: number | null } | null;
  planType: string | null;
  rateLimitReachedType: string | null;
}

export interface CodexQuota {
  account: { type: string | null; planType: string | null } | null;
  rateLimits: CodexRateLimitSnapshot | null;
  rateLimitsByLimitId: Record<string, CodexRateLimitSnapshot>;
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
}

export interface CodexAccountPoolAccount {
  id: string;
  label: string;
  kind?: "codex-account" | "api-provider";
  health: "ready" | "degraded" | "starting";
  selectedForNewThreads: boolean;
  routingBlocked?: boolean;
  /** quota_logout | paused | plus | reauth | quota_exhausted */
  routingBlockedReason?: string | null;
  /** Being re-read in the background; `lastCheckedAt` still describes the shown data. */
  refreshing?: boolean;
  quotaLogout?: "pending" | "complete";
  assignedThreadCount: number;
  activeRequests: number;
  lastError: string | null;
  lastCheckedAt: string | null;
  limitsUpdatedAt?: string | null;
  quota: CodexQuota;
}

export interface CodexAccountPool {
  strategy: "single-account" | "highest-remaining-sticky-thread";
  currentThreadHasBranchNotice?: boolean;
  currentThreadAccountId?: string | null;
  currentThreadAccountLabel?: string | null;
  accounts: CodexAccountPoolAccount[];
  /** The server answered from its snapshot and is re-reading accounts in the background. */
  refreshing?: boolean;
  updatedAt: string;
}

export interface CodexTokenBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface CodexLeaderboardModelUsage extends CodexTokenBreakdown {
  model: string;
  effort: string | null;
  sessionCount: number;
  quotaPercent?: number | null;
  poolQuotaPercent?: number | null;
}

export interface CodexLeaderboardUserUsage extends CodexTokenBreakdown {
  userId: string;
  displayName?: string | null;
  poolQuotaPercent?: number | null;
  sharePercent: number;
  quotaPercent: number | null;
  sessionCount: number;
  models: CodexLeaderboardModelUsage[];
}

export interface CodexLeaderboardScope {
  totalTokens: number;
  resetAt: number | null;
  resetWindowMins: number | null;
  startAt: number | null;
  quotaUsedPercent: number | null;
  users: CodexLeaderboardUserUsage[];
}

export interface CodexLeaderboard {
  currentCycle: CodexLeaderboardScope;
  lifetime: CodexLeaderboardScope;
  updatedAt: string;
  errors: string[];
  quotaAccountCount?: number;
}

export interface TrackedQuotaDayAccount {
  accountId: string;
  accountLabel: string;
  userTokens: number;
  quotaPercent: number;
}

export interface TrackedQuotaDay {
  date: string;
  userTokens: number;
  quotaPercent: number;
  accounts: TrackedQuotaDayAccount[];
}

export interface TrackedQuotaAccount {
  independentTokens?: boolean;
  accountId: string;
  accountLabel: string;
  cycleStartAt: number | null;
  resetAt: number | null;
  accountUsedPercent: number | null;
  accountRemainingPercent: number | null;
  userCycleTokens: number;
  userCycleQuotaPercent: number;
  todayTokens: number;
  todayQuotaPercent: number;
}

export interface TrackedQuotaUsage {
  userId: string;
  timeZone: string;
  today: string;
  dailyLimitPercent: number;
  dailyLimitEnforced?: boolean;
  unlimitedAccountId: string | null;
  todayQuotaPercent: number;
  blocked: boolean;
  accounts: TrackedQuotaAccount[];
  days: TrackedQuotaDay[];
  updatedAt: string;
  errors: string[];
}

export interface CodexSkill {
  name: string;
  displayName: string;
  shortDescription: string | null;
  description: string;
  scope: string | null;
  enabled: boolean;
  defaultPrompt: string | null;
}

export interface CodexSkillsResponse {
  data: CodexSkill[];
  errors: Array<{ cwd: string; path: string; message: string }>;
}


export interface LocalSendTestResult {
  sshHost: string;
  sshUser: string;
  sshPort: number;
  destinationPath: string;
}

export interface LocalSendResult {
  sourcePath: string;
  relativePath: string;
  name: string;
  size: number;
  sshHost: string;
  sshUser: string;
  sshPort: number;
  destinationPath: string;
  remoteFile: string;
  stdout?: string;
  stderr?: string;
}

export type ThreadExportFormat = "markdown" | "json";

export interface ThreadExportResult {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mime: string;
  rawUrl: string;
  format: ThreadExportFormat;
  outputPath: string;
  sentLocal?: LocalSendResult;
}

export interface SessionMigrationResult {
  sourceLabel: string;
  projectId: string | null;
  projectName: string | null;
  sourceOwnedThreadCount: number;
  sourceSessionCount: number;
  importedThreadIds: string[];
  alreadyPresentThreadIds: string[];
  skippedThreadIds: string[];
}

export interface ThreadSummary {
  runtimeCapabilities?:{model:string;tools:string[];skills:string[];mcpServers:Array<{name:string;status:string}>}|null;
  runtimeFeatures?:{steer?:boolean;[key:string]:boolean|undefined};
  id: string;
  answeredQuestionItemIds?: string[];
  questionAnswers?: Record<string, unknown>;
  sessionId: string;
  preview: string;
  name: string | null;
  pinned?: boolean;
  configuredModel?: string | null;
  configuredReasoningEffort?: ReasoningEffort | null;
  /** The conversation's own speed tier (null = standard); shared by every device. */
  configuredServiceTier?: "fast" | "ultrafast" | null;
  collaborationMode?: "plan" | "default";
  cwd: string;
  updatedAt: number;
  createdAt: number;
  status: unknown;
  turns: Turn[];
  searchMatch?: ThreadSearchMatch;
  searchMatches?: ThreadSearchMatch[];
  searchHitCount?: number;
  projectId?: string;
  /** The account the conversation runs on now (absent from older servers, null when unknown). */
  account?: ThreadAccountTag | null;
  /** Automatic capacity switches, oldest first (absent when there were none). */
  accountSwitches?: ThreadAccountSwitch[];
}

export interface ThreadSearchMatch {
  threadId: string;
  turnId: string;
  itemId: string;
  query: string;
  snippet: string;
  cursor: string;
  /** Absent for hits in migrated display history; `cursor` then addresses that page. */
  ordinal?: number;
}

export type { SideChat, SideChatChange, SideChatStatus } from "../shared/sideChat";
export type { ThreadAccountSwitch, ThreadAccountTag } from "../shared/threadAccount";

export interface ThreadPresentation {
  threadId: string;
  pinned: boolean;
  manualOrder: number | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
}

export interface ThreadContextStatus {
  runtime?:'claude-code';
  claudeUsage?:{model:string;inputTokens:number;cacheReadTokens:number;cacheWriteTokens:number;outputTokens:number;thinkingTokens:number|null;contextWindow:number|null;windowSource:'runtime'|'model_default'|'unknown';at:string}|null;
  usedTokens: number | null;
  contextWindow: number | null;
  usedPercent: number | null;
  compactTokenLimit: number | null;
  effectiveCompactTokenLimit: number | null;
  compactAtPercent: number | null;
  warningPercent: number;
  lastTokenCountAt: string | null;
  compactedAt: string[];
  config: ThreadContextConfig;
  pin: ThreadContextPin;
}

export interface Turn {
  id: string;
  status: unknown;
  startedAt: number | null;
  completedAt: number | null;
  items: ThreadItem[];
  userMessage?: unknown;
  prompt?: unknown;
  input?: unknown;
  message?: unknown;
  request?: unknown;
  submission?: unknown;
  [key: string]: unknown;
}

export type ThreadItem = {
  type: string;
  id: string;
  role?: string;
  text?: string;
  message?: unknown;
  input?: unknown;
  prompt?: unknown;
  output?: unknown;
  value?: unknown;
  content?: unknown;
  command?: string;
  cwd?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: unknown[];
  server?: string;
  tool?: string;
  query?: string;
  summary?: string[];
  [key: string]: unknown;
};

export interface ThreadReadResponse {
  thread: ThreadSummary;
  history?: ThreadHistoryPage;
}

export interface SubagentThreadSummary {
  inherited?: boolean;
  inheritedFromThreadId?: string;
  id: string;
  name: string;
  parentThreadId: string;
  model?: string | null;
  reasoningEffort?: string | null;
  state: string;
  updatedAt?: number | string | null;
  createdAt?: string | null;
  lastTaskAt?: string | null;
}

export interface SubagentDirectoryPage {
  total: number;
  activeCount: number;
  historyCount: number;
  unknownCount: number;
  matchedCount?: number;
  hasMore: boolean;
  nextCursor: string | null;
}
export interface SubagentDirectoryResponse {
  data: SubagentThreadSummary[];
  page?: SubagentDirectoryPage;
}

export interface ThreadHistoryPage {
  totalItems: number;
  returnedItems: number;
  before: number;
  nextBefore: number;
  hasOlder: boolean;
  nextCursor?: string | null;
  indexState?: "fresh" | "stale" | "built";
}

export interface ThreadListResponse {
  hiddenThreadIds?: string[];
  data: ThreadSummary[];
  nextCursor: string | null;
  backwardsCursor: string | null;
}

export interface SocketMessage {
  type: string;
  requestId?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
}

export interface CodexNotification {
  method?: string;
  params?: Record<string, unknown>;
}

export interface LiveAgentMessage {
  itemId: string;
  sourceItemId?: string;
  threadId: string | null;
  turnId: string | null;
  phase?: "commentary" | "final_answer";
  text: string;
  completed: boolean;
  streamState?: "streaming" | "completed" | "interrupted" | "superseded";
  sequence?: number;
  startedAt: string;
  updatedAt: string;
}

export interface LiveTurnState {
  threadId: string | null;
  turnId: string | null;
  status: "running" | "completed";
  startedAt: string;
  updatedAt: string;
}

export interface LiveToolItem {
  description?: string;
  collaboration?: Record<string, unknown>;
  sourceItemId?: string;
  itemId: string;
  threadId: string | null;
  turnId: string | null;
  tool: string;
  input: string;
  output: string;
  completed: boolean;
  sequence?: number;
  startedAt: string;
  updatedAt: string;
}

export interface LiveStateSnapshot {
  reasoningMessages?: LiveReasoningMessage[];
  agentMessages: LiveAgentMessage[];
  toolItems: LiveToolItem[];
  activeTurns: LiveTurnState[];
  updatedAt: string | null;
}

export interface ProjectFile {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mime: string;
  rawUrl: string;
  uploadDir?: string;
}

export interface ProjectFilePreview extends ProjectFile {
  line: number | null;
  kind: "markdown" | "text" | "image" | "video" | "pdf" | "binary";
  truncated: boolean;
  content?: string;
}
