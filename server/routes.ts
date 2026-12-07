import { claudePendingProfiles, isReclaudeModel } from "../shared/agentRuntime.js";
import { newConversationDefaults } from "../shared/newConversationDefaults.js";
import { CodexBackgroundTasks } from "./codexBackgroundTasks.js";
import { assertRuntimeModel, effectiveRuntimeModel, getClaudeService } from "./claudeService.js";
import { getRuntimeHistoryTransfer } from "./runtimeHistoryTransfer.js";
import fs from "node:fs";
import {historyImageStream} from './historyImage.js';
import { cachedClaudeBilling } from './claudeBilling.js';
import { registerProviderQuotaRoutes } from "./providerQuota.js";
import { registerMemberManagementRoutes } from "./memberManagement.js";
import { overlayJournal } from "./timelineJournal.js";
import { questionAnswersForPage } from "./questionAnswers.js";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import type { MultipartFile } from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CodexBridge } from "./codexBridge.js";
import { isAccountPoolBridge } from "./accountPoolBridge.js";
import { clientAccountSwitch, withThreadAccount, type ThreadAccountLookup } from "./threadAccountView.js";
import { PROVIDER_ACCOUNT_LABELS, accountShortLabel, threadAccountTag } from "../shared/threadAccount.js";
import { ComposerPredictions } from "./composerPredictions.js";
import { LegacyRollbackConflictError } from "./legacyRollback.js";
import { rolloutLogicalStat, rolloutReadStream, MAX_FULL_HISTORY_BYTES, HistoryMemoryLimitError } from './rolloutStorage.js';
import { authenticatedUserFromHeaders } from "./auth.js";
import { AppError } from "./appErrors.js";
import { assertServiceTierEnabled, requestedServiceTier } from "./serviceTier.js";
import { mintBrowserMcpConfig, bindBrowserMcpThread, browserMcpForThread } from "./browserRoutes.js";
import {claudeSubagentDirectory,claudeSubagentPage} from './claudeSubagents.js';
import { registerScheduledTaskMcp } from "./scheduledTaskMcp.js";
import { isLegacyGeneratedBranchPin } from "./branchContext.js";
import { defaults, serverConfig } from "./config.js";
import { createCrossAccountForkSnapshot } from "./crossAccountFork.js";
import { assertLargeBranchMemory, BranchConflictError, branchGate, copyLargeThreadBranch, isLegacyRollout, largeThreadForkBytes, largeBranchMemoryBudget, relocateLargeThreadBranch } from "./largeThreadFork.js";
import {toolArchiveRoot,toolArchivePath,readToolArchiveSummary,type ToolArchiveSummary} from "./toolOutputArchive.js";
import { DEFAULT_USER_ID, type ProjectStore, type ThreadPresentation } from "./db.js";
import { registerSideChatRoutes } from "./sideChatRoutes.js";
import { closeSideChat } from "./sideChats.js";
import { listBrowsableDirectories } from "./directoryBrowser.js";
import { isInternalUserMessageText } from "./internalUserMessage.js";
import { isContextCompactionItem, isGenericContextLossReply } from "./contextRecovery.js";
import { ensureProjectDirectory, PathPolicyError, ProtectedPathError, resolveProjectFilePath, UploadOwnerError, type UploadOwnerRestriction } from "./pathPolicy.js";
import { canCreateWebMember } from "../shared/memberManagement.js";
import { findThreadJsonlPathById, paginateThreadPayload, readThreadFromJsonl, readThreadSummaryFromJsonl, threadJsonlMatchesSearch, threadJsonlSessionsRoot, threadHistoryRuntimeHomes } from "./threadFallback.js";
import {readArchivedThreadIndex} from "./archivedThreadIndex.js";
import { isProjectLocalHook, listHooksForProject } from "./hookTrust.js";
import { assertRepositoryWithinProject, createManagedWorktree, discoverGitRepositories, removeManagedWorktree } from "./worktree.js";
import { indexedItemStartOffset, locateIndexedThreadItem, readIndexedThreadItem, readIndexedThreadPage, warmThreadIndex } from "./threadEventIndex.js";
import { isCitationRef, resolveCitationRefs, type CitationMap } from "./citationIndex.js";
import { siteFavicon } from "./faviconProxy.js";
import {displayPath,displayTransfer,readMigrationDisplay,migrationDisplayItem} from './migrationDisplay.js';
import { branchHistoryAncestors, readBranchHistoryItem, readBranchHistoryPage } from "./branchHistory.js";
import { searchChatThreadHits, searchChatThreads, searchMigrationDisplayHits, startChatSearch } from "./chatSearch.js";
import { listAllCodexThreads, THREAD_LIST_PAGE_SIZE } from "./threadList.js";
import { contextWindowMeasuredForConfig, defaultThreadContextConfig, readThreadContextUsage, resolveThreadContextConfig, ThreadContextConfigError, threadContextFeatureEnabled, threadContextConfigOverrides, threadTurnContextConfigOverrides } from "./threadContext.js";
import { pushPublicKey, sendUserPush } from "./webPush.js";
import { pushSubscriptionSchema, validatePushEndpoint } from "./pushProtocol.js";
import { configuredSubagentRuntimeHomes, findSubagentDescendant, readSubagentDirectoryPage, subagentsForInheritance, resolveSubagentHistoryFile } from "./subagentHistory.js";
import {freezeInheritedSubagents} from './subagentInheritance.js';
import {indexedBranchCutoffTime} from './threadEventIndex.js';
import { executionSettingsOverrides, queueScheduledPrompt, resumeThreadIfUnloaded, ScheduleConflictError, ScheduledTaskStore, type ScheduleRule } from "./scheduledTasks.js";
import { sandboxSchema, type ReasoningEffort, createProjectSchema, createWorkspaceDirectorySchema, createWorktreeSchema, updateProjectSchema, localSendSettingsSchema, sendLocalFileSchema, threadExportSchema, threadBranchSchema, threadReadQuerySchema, threadPresentationSchema, threadContextPinSchema, threadContextConfigSchema, threadModelProfileSchema, threadServiceTierSchema, threadOrderSchema } from "./routeSchemas.js";
import { listModelProfiles } from "./modelProfiles.js";
export { type PublicModelProfile, invalidateModelCatalogCache, modelProfilesFromCatalog, orderGptByVersion, mergeModelProfiles } from "./modelProfiles.js";
import { sanitizeCodexQuota, readCachedCodexQuota, sanitizeSkillsList, sanitizeMcpServerStatus } from "./codexStatusSanitize.js";
export { sanitizeMcpServerStatus } from "./codexStatusSanitize.js";
import { presentLeaderboard, contributesLeaderboardQuota, leaderboardCache, mergeClaudeTokens, apiLeaderboardCycleWindow, readCodexLeaderboard, readCachedCodexLeaderboard, leaderboardAccountSources, allowedAccountForUser, readTrackedQuotaUsage, assertTrackedUserQuotaAvailable } from "./leaderboardQuota.js";
export { filterDeletedLeaderboardUsers, presentLeaderboard, type PublicTrackedQuotaDayAccount, type PublicTrackedQuotaDay, type PublicTrackedQuotaAccount, type PublicTrackedQuotaUsage, estimatedQuotaPercent, userIdFromSessionCwd, claudeTokenLeaderboard, apiLeaderboardCycleWindow, usageInLeaderboardCycle, estimateLifetimeTokenQuota, mergeAccountLeaderboards, applyAccruedTrackedQuota, summarizeLeaderboardFile, allowedAccountForUser, withCurrentTrackedQuotaPolicy, readTrackedQuotaUsage, invalidateTrackedQuotaCacheForUser, assertTrackedUserQuotaAvailable, assertTrackedDailyQuotaWithinLimit } from "./leaderboardQuota.js";
import { settingsForCurrentAccessDevice, testLocalSendSettingsViaSsh, sendFileToLocalViaSsh } from "./localSendSsh.js";
import { handoffInFlightUsers, type HandoffJob, handoffJobs, handoffJobIdsByUser, handoffSourceSettings, parseHandoffSourceFromBody, extractHandoffArchive, receiveHandoffArchiveFromSource, handoffResultMessage, importHandoffArchive } from "./handoffArchive.js";
import { validateServerOutputPath, exportFileName, renderThreadExport } from "./threadExport.js";
import { uploadRoot, userWorkspaceRoot, asRecord, stringOrNull, numberOrNull, safeUploadName, safeFolderSegment, timestampSegment, requestClientHost, searchableTextFromValue } from "./routeUtils.js";

const maxPreviewBytes = 2 * 1024 * 1024;

const textExtensions = new Set([
  ".c",
  ".cc",
  ".conf",
  ".cpp",
  ".css",
  ".csv",
  ".env",
  ".go",
  ".h",
  ".hpp",
  ".htm",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".log",
  ".mjs",
  ".mmd",
  ".mermaid",
  ".py",
  ".rs",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml"
]);
const markdownExtensions = new Set([".md", ".markdown", ".mdx"]);
const imageExtensions = new Set([".gif", ".jpeg", ".jpg", ".png", ".svg", ".webp"]);
const videoExtensions = new Set([".m4v", ".mov", ".mp4", ".webm"]);
const mimeTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".mmd": "text/plain; charset=utf-8",
  ".mermaid": "text/plain; charset=utf-8",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mdx": "text/markdown; charset=utf-8",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".toml": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8"
};

function fileKind(filePath: string): "markdown" | "text" | "image" | "video" | "pdf" | "binary" {
  const extension = path.extname(filePath).toLowerCase();
  if (markdownExtensions.has(extension)) {
    return "markdown";
  }
  if (textExtensions.has(extension)) {
    return "text";
  }
  if (imageExtensions.has(extension)) {
    return "image";
  }
  if (videoExtensions.has(extension)) {
    return "video";
  }
  if (extension === ".pdf") {
    return "pdf";
  }
  return "binary";
}

function mimeTypeForPath(filePath: string): string {
  return mimeTypes[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Rendered by the browser as a document (and able to run script) when opened inline. */
const activeDocumentExtensions = new Set([".html", ".htm", ".svg", ".xml", ".xhtml"]);
export const rawDocumentCsp = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'";

/** Security headers for every raw/preview file response. */
export function rawFileSecurityHeaders(filePath: string): Record<string, string> {
  const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
  if (activeDocumentExtensions.has(path.extname(filePath).toLowerCase())) headers["Content-Security-Policy"] = rawDocumentCsp;
  return headers;
}

/**
 * Upload folders shared by every member (legacy images restored without a known
 * owner). CODEX_WEB_SHARED_UPLOAD_FOLDERS is a comma separated list.
 */
const sharedUploadFolders = (process.env.CODEX_WEB_SHARED_UPLOAD_FOLDERS ?? "wuming").split(",").map((item) => item.trim()).filter(Boolean);

/** Administrators keep access to every upload folder; members only to their own. */
export function uploadOwnerRestriction(userId: string): UploadOwnerRestriction | undefined {
  if (userId === DEFAULT_USER_ID || canCreateWebMember(userId)) return undefined;
  return { owner: safeFolderSegment(userId, "anonymous"), roots: [uploadRoot], sharedFolders: sharedUploadFolders };
}

function rawFileUrl(projectId: string, relativePath: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/files/raw?path=${encodeURIComponent(relativePath)}`;
}

function uploadBatchDirectory(username: string): string {
  return path.join(uploadRoot, safeFolderSegment(username, "anonymous"), timestampSegment());
}

function uniqueUploadTarget(projectRoot: string, batchDirectory: string, filename: string): { filePath: string; relativePath: string } {
  const safeName = safeUploadName(filename);
  const parsed = path.parse(safeName);
  const root = path.resolve(batchDirectory);
  for (let index = 0; index < 10_000; index += 1) {
    const name = index === 0 ? safeName : `${parsed.name}-${index + 1}${parsed.ext}`;
    const candidate = path.resolve(root, name);
    if (!candidate.startsWith(`${root}${path.sep}`)) {
      throw new Error("Invalid upload filename.");
    }
    const target = resolveProjectFilePath(projectRoot, candidate, {
      mustExist: false,
      allowOutsideRoot: true,
      purpose: "create"
    });
    if (!fs.existsSync(target.filePath)) {
      return target;
    }
  }
  throw new Error("Unable to allocate a unique upload filename.");
}

async function saveMultipartFile(projectRoot: string, batchDirectory: string, part: MultipartFile): Promise<{
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mime: string;
  rawUrl: string;
}> {
  const target = uniqueUploadTarget(projectRoot, batchDirectory, part.filename || "upload");
  fs.mkdirSync(path.dirname(target.filePath), { recursive: true, mode: 0o700 });
  const writer = fs.createWriteStream(target.filePath, { flags: "wx", mode: 0o600 });
  let created = false;
  writer.once("open", () => { created = true; });
  try {
    await pipeline(part.file, writer);
  } catch (error) {
    // "wx" failing with EEXIST means another request owns that file.
    if (created) fs.rmSync(target.filePath, { force: true });
    throw error;
  }
  const stat = fs.statSync(target.filePath);
  return {
    name: path.basename(target.filePath),
    path: target.filePath,
    relativePath: target.relativePath,
    size: stat.size,
    mime: part.mimetype || mimeTypeForPath(target.filePath),
    rawUrl: ""
  };
}

/** Mirrors the client-side check in frontend/src/api.ts (uploadLimitError). */
const UPLOAD_MAX_FILE_BYTES = 64 * 1024 * 1024;
const UPLOAD_MAX_FILES = 12;

/** Multipart limits surface as plugin errors with English text and used to become HTTP 500. */
function uploadLimitMessage(error: unknown): string | null {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (code === "FST_REQ_FILE_TOO_LARGE") return `单个文件不能超过 ${UPLOAD_MAX_FILE_BYTES / 1024 / 1024} MB，本次没有上传任何文件。`;
  if (code === "FST_FILES_LIMIT") return `一次最多上传 ${UPLOAD_MAX_FILES} 个文件，本次没有上传任何文件，请分批上传。`;
  if (code === "FST_PARTS_LIMIT") return "上传内容过多，本次没有上传任何文件，请分批上传。";
  return null;
}

function errorStatus(error: unknown): number {
  if (error instanceof Error && 'code' in error && error.code === 'memory_pressure') return 503;
  if (error instanceof Error && "code" in error && error.code === "claude_session_rate_limit") return 429;
  if (error instanceof Error && "code" in error && ["claude_weekly_limit", "claude_five_hour_limit"].includes(String(error.code))) return 429;
  if (error instanceof Error && "code" in error && String(error.code).startsWith("migration_")) return 409;
  if (error instanceof Error && "code" in error && error.code === "runtime_not_connected") return 409;
  if (error instanceof HistoryMemoryLimitError) return 413;
  if (error instanceof LegacyRollbackConflictError || error instanceof ScheduleConflictError || error instanceof BranchConflictError) return 409;
  if (error instanceof ProtectedPathError || error instanceof UploadOwnerError) return 403;
  if (error instanceof PathPolicyError || error instanceof z.ZodError || error instanceof ThreadContextConfigError) {
    if (error instanceof PathPolicyError && error.message === "File does not exist.") {
      return 404;
    }
    return 400;
  }
  return 500;
}

function loginUserIdFromRequest(request: { headers: Record<string, unknown> }): string {
  const username = authenticatedUserFromHeaders(request.headers as any);
  if (!username || username === "auth-disabled") {
    return DEFAULT_USER_ID;
  }
  return username.trim() || DEFAULT_USER_ID;
}

function currentUserFromRequest(request: { headers: Record<string, unknown> }, store: ProjectStore) {
  const userId = loginUserIdFromRequest(request);
  return store.ensureUser(userId, userId);
}

function userIdFromRequest(request: { headers: Record<string, unknown> }, store: ProjectStore): string {
  return currentUserFromRequest(request, store).id;
}

function requestHostname(request: { headers: Record<string, unknown>; hostname?: string }): string {
  const host = typeof request.headers.host === "string" ? request.headers.host : request.hostname ?? "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return (end === -1 ? host.slice(1) : host.slice(1, end)).toLowerCase();
  }
  return host.split(":")[0].toLowerCase();
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" || hostname === "0:0:0:0:0:0:0:1" || hostname === "127.0.0.1" || hostname.startsWith("127.");
}

function systemDirectoryPickerAvailableForRequest(request: { headers: Record<string, unknown>; hostname?: string }): boolean {
  return process.platform === "darwin" && isLoopbackHostname(requestHostname(request));
}

function threadIdFromListItem(item: unknown): string | null {
  if (!item || typeof item !== "object") {
    return null;
  }
  const record = item as { id?: unknown; threadId?: unknown };
  if (typeof record.id === "string" && record.id.trim()) {
    return record.id;
  }
  if (typeof record.threadId === "string" && record.threadId.trim()) {
    return record.threadId;
  }
  return null;
}

function normalizeSearchTerm(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function searchTerms(query: string): string[] {
  return normalizeSearchTerm(query).split(/\s+/).filter(Boolean);
}

/** A branch is named after its source with " - <target account>" appended (the short label: the
 * last four digits of a six-digit label), which is how the sidebar tells branches apart. A suffix
 * naming the source or target account or a provider (left by the source's own branching) or
 * " · 分支" is dropped first, so names do not pile up " - 0707 - 0831". */
export function branchTitle(sourceName: string, targetAccountLabel: string | null, sourceAccountLabel: string | null): string {
  let base = sourceName.trim() || "会话";
  const labels = [sourceAccountLabel, targetAccountLabel, ...PROVIDER_ACCOUNT_LABELS].map(label => label?.trim()).filter((label): label is string => Boolean(label));
  const suffixes = [...new Set(labels.flatMap(label => [` - ${accountShortLabel(label)}`, ` - ${label}`])), " · 分支"];
  for (const suffix of suffixes) {
    if (base.endsWith(suffix)) {
      base = base.slice(0, -suffix.length).trimEnd() || "会话";
      break;
    }
  }
  const label = targetAccountLabel?.trim();
  if (!label) return Array.from(base).slice(0, 160).join("");
  const suffix = ` - ${accountShortLabel(label)}`;
  return `${Array.from(base).slice(0, Math.max(0, 160 - Array.from(suffix).length)).join("")}${suffix}`;
}

function itemMatchesSearch(item: unknown, query: string): boolean {
  if (!query) {
    return true;
  }
  const text = searchableTextFromValue(item).toLowerCase();
  return text.includes(query) || searchTerms(query).every((term) => text.includes(term));
}

function listItemUpdatedAt(item: unknown): number {
  const record = asRecord(item);
  return numberOrNull(record.updatedAt) ?? numberOrNull(record.updated_at) ?? numberOrNull(record.recencyAt) ?? 0;
}

function resolvedThreadModelPresentation(
  store: ProjectStore,
  userId: string,
  threadId: string,
  presentation: ThreadPresentation | undefined
): { model: string; reasoningEffort: ReasoningEffort } {
  const owner = store.getThreadOwner(threadId);
  const ownerProject = owner?.userId === userId ? store.getProject(owner.projectId, userId) : null;
  return {
    model: presentation?.model ?? ownerProject?.defaultModel ?? defaults.model,
    reasoningEffort: presentation?.reasoningEffort ?? ownerProject?.defaultReasoningEffort ?? defaults.reasoningEffort
  };
}

export function applyThreadPresentation(
  thread: unknown,
  presentation: ThreadPresentation | undefined,
  modelPresentation: { model: string; reasoningEffort: ReasoningEffort }
): Record<string, unknown> {
  return {
    ...asRecord(thread),
    pinned: presentation?.pinned === true,
    configuredModel: modelPresentation.model,
    configuredReasoningEffort: modelPresentation.reasoningEffort,
    configuredServiceTier: presentation?.serviceTier ?? null
  };
}

/**
 * Thread lists render `name` (first line, at most 80 characters) or a one-line
 * snippet, but `preview` carried the whole first prompt. A pasted document or a
 * branch handoff summary then rode along in every list response (the page
 * re-reads the list each time a phone app returns to the foreground) and in
 * the browser's localStorage list cache. The full prompt stays in the history.
 */
const THREAD_LIST_PREVIEW_CHARS = 280;
function listPreview(preview: string): string {
  if (preview.length <= THREAD_LIST_PREVIEW_CHARS) return preview;
  let characters = 0, end = 0;
  for (const character of preview) {
    if (characters === THREAD_LIST_PREVIEW_CHARS) return `${preview.slice(0, end)}…`;
    characters += 1;
    end += character.length;
  }
  return preview;
}

function sortThreadsForUser(store: ProjectStore, userId: string, items: unknown[], accounts?: ThreadAccountLookup): unknown[] {
  const listedIds = items.map(threadIdFromListItem).filter((threadId): threadId is string => Boolean(threadId));
  const preferences = store.getThreadPresentation(userId, listedIds);
  const switches = accounts?.switches(listedIds, 5);
  return items
    .map((item, index) => {
      const threadId = threadIdFromListItem(item);
      const presentation = threadId ? preferences.get(threadId) : undefined;
      const modelPresentation = threadId ? resolvedThreadModelPresentation(store, userId, threadId, presentation) : null;
      const record = asRecord(item);
      return {
        item: threadId
          ? {
              ...record,
              ...(typeof record.preview === "string" ? { preview: listPreview(record.preview) } : {}),
        name: presentation?.displayName ?? record.name,
              pinned: presentation?.pinned === true,
              configuredModel: modelPresentation?.model ?? null,
              configuredReasoningEffort: modelPresentation?.reasoningEffort ?? null,
              configuredServiceTier: presentation?.serviceTier ?? null,
              ...(accounts ? { account: accounts.account(threadId) } : {}),
              ...(switches?.get(threadId) ? { accountSwitches: switches.get(threadId) } : {})
            }
          : item,
        pinned: presentation?.pinned === true,
        manualOrder: presentation?.manualOrder ?? null,
        originalIndex: index
      };
    })
    .sort((left, right) => {
      if (left.pinned !== right.pinned) {
        return left.pinned ? -1 : 1;
      }
      if (left.manualOrder !== null && right.manualOrder !== null && left.manualOrder !== right.manualOrder) {
        return left.manualOrder - right.manualOrder;
      }
      if (left.manualOrder !== null) {
        return -1;
      }
      if (right.manualOrder !== null) {
        return 1;
      }
      const byUpdatedAt = listItemUpdatedAt(right.item) - listItemUpdatedAt(left.item);
      return byUpdatedAt || left.originalIndex - right.originalIndex;
    })
    .map((entry) => entry.item);
}

function listItemSummaryFromThread(thread: unknown): unknown {
  const record = asRecord(thread);
  return {
    ...record,
    turns: [],
    preview: stringOrNull(record.preview) ?? stringOrNull(record.name) ?? "",
    updatedAt: numberOrNull(record.updatedAt) ?? numberOrNull(record.updated_at) ?? 0,
    createdAt: numberOrNull(record.createdAt) ?? numberOrNull(record.created_at) ?? 0,
    status: record.status ?? { type: "notLoaded" }
  };
}

function threadUserItemText(item: Record<string, unknown>): string {
  for (const value of [item.text, item.message, item.input, item.prompt]) {
    if (typeof value === "string") return value;
  }
  if (Array.isArray(item.content)) {
    return item.content.map((part) => {
      if (typeof part === "string") return part;
      const record = asRecord(part);
      return typeof record.text === "string" ? record.text : typeof record.content === "string" ? record.content : "";
    }).filter(Boolean).join("\n");
  }
  return "";
}

export function sanitizeThreadPayloadForClient<T>(value: T): T {
  const root = asRecord(value);
  const thread = asRecord(root.thread ?? value);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turnValue of turns) {
    const turn = asRecord(turnValue);
    const items = Array.isArray(turn.items) ? turn.items : [];
    const containsContextCompaction = items.some(isContextCompactionItem);
    const clientItems = items.filter((itemValue) => {
      const item = asRecord(itemValue);
      const itemType = typeof item.type === "string" ? item.type.toLowerCase() : "";
      const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
      if (isContextCompactionItem(item)) {
        return false;
      }
      if (
        containsContextCompaction
        && (role === "assistant" || itemType.includes("agent"))
        && isGenericContextLossReply(threadUserItemText(item))
      ) {
        return false;
      }
      if (role !== "user" && !itemType.includes("user")) return true;
      const text = threadUserItemText(item).trim();
      return !isInternalUserMessageText(text);
    });
    turn.items = clientItems;
    for (const itemValue of clientItems) {
      const item = asRecord(itemValue);
      const itemType = typeof item.type === "string" ? item.type : "";
      const savedPath = stringOrNull(item.savedPath) ?? stringOrNull(item.saved_path) ?? stringOrNull(item.imagePath) ?? stringOrNull(item.image_path);
      if (savedPath && /image/i.test(itemType)) {
        item.savedPath = savedPath;
        item.imagePath = savedPath;
        if (typeof item.result === "string" && item.result.length > 1024) {
          delete item.result;
          item.resultOmitted = true;
        }
      }
    }
  }
  return value;
}

function hasRenderableThreadTurns(value: unknown): boolean {
  const thread = asRecord(value);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return turns.some((turn) => {
    const items = Array.isArray(asRecord(turn).items) ? asRecord(turn).items as unknown[] : [];
    return items.some((item) => {
      const record = asRecord(item);
      if (typeof record.text === "string" && record.text.trim()) {
        return true;
      }
      if (typeof record.command === "string" && record.command.trim()) {
        return true;
      }
      if (typeof record.aggregatedOutput === "string" && record.aggregatedOutput.trim()) {
        return true;
      }
      if (Array.isArray(record.content) && searchableTextFromValue(record.content).trim()) {
        return true;
      }
      if (Array.isArray(record.summary) && record.summary.length) {
        return true;
      }
      return false;
    });
  });
}

async function readThreadPreferJsonlFallback(threadId: string, bridgeResult: unknown): Promise<unknown> {
  const thread = asRecord(asRecord(bridgeResult).thread);
  if (hasRenderableThreadTurns(thread)) {
    return sanitizeThreadPayloadForClient(bridgeResult);
  }
  const fallbackPath = await findThreadJsonlPathById(threadId);
  if (!fallbackPath) {
    return sanitizeThreadPayloadForClient(bridgeResult);
  }
  const fallback = sanitizeThreadPayloadForClient(await readThreadFromJsonl(fallbackPath, threadId));
  return hasRenderableThreadTurns(asRecord(fallback).thread) ? fallback : sanitizeThreadPayloadForClient(bridgeResult);
}

async function readOwnedThreadForList(bridge: CodexBridge, threadId: string): Promise<unknown | null> {
  // The persisted session is both faster and more complete than app-server's
  // global list recovery for an old thread. A Claude thread has no Codex rollout; searching
  // the sessions tree for one only ever came back empty (and cost a full walk per thread).
  const fallbackPath = getClaudeService(bridge)?.owns(threadId) ? null : await findThreadJsonlPathById(threadId);
  if (fallbackPath) {
    return await readThreadSummaryFromJsonl(fallbackPath, threadId);
  }
  try {
    const result = await bridge.request("thread/read", { threadId, includeTurns: false }, 30_000);
    return asRecord(result).thread ?? null;
  } catch {
    return null;
  }
}

async function threadMatchesSearch(bridge: CodexBridge, item: unknown, query: string): Promise<boolean> {
  if (!query || itemMatchesSearch(item, query)) {
    return true;
  }
  const threadId = threadIdFromListItem(item);
  if (!threadId) {
    return false;
  }
  const fallbackPath = await findThreadJsonlPathById(threadId);
  if (fallbackPath) {
    return threadJsonlMatchesSearch(fallbackPath, query);
  }
  const fullThread = await readOwnedThreadForList(bridge, threadId);
  return itemMatchesSearch(fullThread, query);
}


async function readOwnedThreadSummariesFromJsonl(ownedThreadIds: Set<string>): Promise<unknown[] | null> {
  const threadIds = [...ownedThreadIds];
  if (!threadIds.length) return [];
  const targets = await Promise.all(threadIds.map(async (threadId) => ({
    threadId,
    filePath: await findThreadJsonlPathById(threadId)
  })));
  // A mixed account project may still contain a legacy thread outside the
  // primary CODEX_HOME. Fall back to app-server's merged list in that case so
  // correctness is preserved while the common current-workspace path stays fast.
  if (targets.some((target) => !target.filePath)) return null;

  const summaries: unknown[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const target = targets[next++];
      if (!target) return;
      try {
        summaries.push(await readThreadSummaryFromJsonl(target.filePath as string, target.threadId));
      } catch {
        // A damaged file needs the normal app-server recovery path.
        summaries.length = 0;
        next = targets.length;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, targets.length) }, () => worker()));
  return summaries.length === targets.length ? summaries : null;
}

const pendingIndexWarm = new Set<string>();
const lastIndexWarm = new Map<string, number>();
let backgroundIndexWarmPromise: Promise<void> | null = null;
// Claude (ReClaude) threads never have a Codex rollout. Looking one up walks the whole
// sessions tree (thousands of readdir calls) and always comes back empty, so callers pass a
// predicate that lets those ids skip the search entirely.
function warmOwnedThreadIndexes(ownedThreadIds: Set<string>, skip?: (threadId: string) => boolean): void {
  for (const id of ownedThreadIds) {
    if (skip?.(id)) continue;
    if (Date.now() - (lastIndexWarm.get(id) ?? 0) > 10_000) pendingIndexWarm.add(id);
  }
  if (backgroundIndexWarmPromise) return;
  backgroundIndexWarmPromise = (async () => {
    while (pendingIndexWarm.size) {
      const threadId = pendingIndexWarm.values().next().value!;
      pendingIndexWarm.delete(threadId);
      try {
        const filePath = await findThreadJsonlPathById(threadId);
        if (filePath) await warmThreadIndex(filePath, threadId);
      } catch {
        // One missing historical file must not starve other users' indexes.
      }
      lastIndexWarm.set(threadId, Date.now());
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  })().finally(() => { backgroundIndexWarmPromise = null; });
}

async function filterOwnedThreadList(
  bridge: CodexBridge,
  items: unknown[],
  ownedThreadIds: Set<string>,
  searchTerm: string,
  hydrateMissing = true
): Promise<unknown[]> {
  const byId = new Map<string, unknown>();
  for (const item of items) {
    const threadId = threadIdFromListItem(item);
    if (threadId && ownedThreadIds.has(threadId)) {
      byId.set(threadId, item);
    }
  }

  for (const threadId of hydrateMissing ? ownedThreadIds : []) {
    if (byId.has(threadId)) {
      continue;
    }
    const fullThread = await readOwnedThreadForList(bridge, threadId);
    // Ownership is the access boundary. A legacy session may retain /home/example-user as
    // its historical cwd after the user's default workspace is moved.
    if (fullThread) {
      byId.set(threadId, listItemSummaryFromThread(fullThread));
    }
  }

  const filtered: unknown[] = [];
  for (const item of byId.values()) {
    if (await threadMatchesSearch(bridge, item, searchTerm)) {
      filtered.push(item);
    }
  }
  return filtered.sort((left, right) => listItemUpdatedAt(right) - listItemUpdatedAt(left));
}

function userWorkspacePath(userId: string): string {
  return path.join(userWorkspaceRoot, safeFolderSegment(userId, "user"));
}

function isWithinDirectory(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Ensure the personal workspace itself is a real, non-symlink directory. */
function ensureUserWorkspaceDirectory(userId: string): string {
  fs.mkdirSync(userWorkspaceRoot, { recursive: true, mode: 0o700 });
  const base = fs.realpathSync(userWorkspaceRoot);
  const expected = path.join(base, safeFolderSegment(userId, "user"));
  try {
    const current = fs.lstatSync(expected);
    if (current.isSymbolicLink() || !current.isDirectory()) throw new PathPolicyError("Personal workspace must be a real directory.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    fs.mkdirSync(expected, { mode: 0o700 });
  }
  const canonical = fs.realpathSync(expected);
  if (canonical !== expected) throw new PathPolicyError("Personal workspace must stay inside its user directory.");
  return canonical;
}

function assertNoSymlinkPath(rootPath: string, targetPath: string): void {
  const root = path.resolve(rootPath), target = path.resolve(targetPath);
  if (!isWithinDirectory(root, target)) throw new PathPolicyError(`Project path must stay under ${root}.`);
  let current = root;
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new PathPolicyError("Project path cannot pass through a symbolic link.");
      if (index < parts.length - 1 && !stat.isDirectory()) throw new PathPolicyError("Project path parent is not a directory.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
}

function ensureUserWorkspaceProjectDirectory(userId: string, inputPath: string, create: boolean): string {
  const root = ensureUserWorkspaceDirectory(userId);
  const candidate = path.resolve(inputPath);
  assertNoSymlinkPath(root, candidate);
  const projectPath = ensureProjectDirectory(candidate, { create, allowedRoot: root, allowOutsideRoot: false });
  assertNoSymlinkPath(root, projectPath);
  if (fs.realpathSync(projectPath) !== projectPath || !isWithinDirectory(root, projectPath)) {
    throw new PathPolicyError("Project path must resolve inside the personal workspace.");
  }
  return projectPath;
}

function ensureProjectsForUser(store: ProjectStore, userId: string) {
  const rootPath = ensureUserWorkspaceDirectory(userId);

  // List the personal workspace first: a newly opened page selects it by
  // default. Existing projects (including historical /home/example-user conversations)
  // are deliberately retained below it.
  const workspace = store.getProjectByRootPath(rootPath, userId) ?? store.createProject({
    name: "我的工作区",
    rootPath,
    userId
  });
  const otherProjects = store.listProjects(userId).filter((project) => project.id !== workspace.id);
  return [workspace, ...otherProjects];
}

const deferredToolOutputPreviewBytes = 4 * 1024;

export function inlineContentDisposition(filename: string): string {
  const fallback = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename)
    .replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${fallback || "file"}"; filename*=UTF-8''${encoded}`;
}

function deferLargeToolOutputs(threadValue: unknown): void {
  const thread = asRecord(threadValue);
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turnValue of turns) {
    const turn = asRecord(turnValue);
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const itemValue of items) {
      const item = asRecord(itemValue);
      let deferredBytes = 0;
      for (const field of ["aggregatedOutput", "output"] as const) {
        const output = item[field];
        if (typeof output !== "string") continue;
        const outputBytes = Buffer.byteLength(output);
        if (outputBytes <= deferredToolOutputPreviewBytes) continue;
        const preview = output.slice(0, deferredToolOutputPreviewBytes);
        item[field] = `${preview}\n\n[完整工具输出 ${outputBytes.toLocaleString("en-US")} bytes，展开后按需加载]`;
        deferredBytes = Math.max(deferredBytes, outputBytes);
      }
      if (deferredBytes > 0) {
        item.outputDeferred = true;
        item.outputBytes = deferredBytes;
      }
    }
  }
}

export function registerRoutes(app: FastifyInstance, bridge: CodexBridge, store: ProjectStore, options: { backgroundIndexing?: boolean; browserTools?: boolean } = {}): void {
  const backgroundIndexing = options.backgroundIndexing !== false && process.env.CODEX_WEB_BACKGROUND_INDEXING !== "0";
  const availableModelProfiles = () => listModelProfiles(isAccountPoolBridge(bridge) ? bridge.uiModelCatalogTargets() : []);
  const claudeService = getClaudeService(bridge);
  // Current account and automatic switches of each conversation, for the sidebar, header and timeline.
  const threadAccounts: ThreadAccountLookup = {
    account: threadId => {
      if (getClaudeService(bridge)?.owns(threadId)) return threadAccountTag("reclaude", "ReClaude");
      const account = isAccountPoolBridge(bridge) ? bridge.getKnownThreadAccount(threadId) : null;
      return account ? threadAccountTag(account.id, account.label) : null;
    },
    switches: (threadIds, perThread) => new Map([...store.threadAccountSwitchesFor(threadIds, perThread)]
      .map(([threadId, records]) => [threadId, records.map(clientAccountSwitch)]))
  };
  const backgroundTasks = new CodexBackgroundTasks(bridge, store);
  app.addHook('onClose', async () => { backgroundTasks.close(); });
  const historyTransfers = getRuntimeHistoryTransfer(bridge,store);
  registerProviderQuotaRoutes(app, request => userIdFromRequest(request, store));
  registerMemberManagementRoutes(app);
  registerSideChatRoutes(app, bridge, store, request => userIdFromRequest(request, store));
  const branchNoticePath = "/api/projects/:id/threads/:threadId/branch-notice";
  app.get<{ Params: { id: string; threadId: string } }>(branchNoticePath, (request, reply) => {
    const userId = userIdFromRequest(request, store);
    reply.header("Cache-Control", "private, no-store");
    return { data: store.getThreadBranchNotice(userId, request.params.id, request.params.threadId) ?? null };
  });
  app.post<{ Params: { id: string; threadId: string } }>(branchNoticePath, (request) => {
    const userId = userIdFromRequest(request, store);
    store.dismissThreadBranchNotice(userId, request.params.id, request.params.threadId);
    return { ok: true };
  });

  const predictions=isAccountPoolBridge(bridge)?new ComposerPredictions(bridge):null;
  app.post<{Params:{id:string;threadId:string}}>("/api/projects/:id/threads/:threadId/prediction",async(request,reply)=>{
    const userId=userIdFromRequest(request,store),owner=store.getThreadOwner(request.params.threadId);
    if(!owner||owner.userId!==userId||owner.projectId!==request.params.id)return reply.code(403).send({error:"Thread does not belong to this user."});
    const parsed=z.object({sourceTurnId:z.string().min(1).max(200),modelKey:z.string().max(120).optional()}).strict().safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:"Invalid prediction request."});
    reply.header("Cache-Control","no-store");
    if(!predictions)return {data:{text:null,sourceTurnId:parsed.data.sourceTurnId,eligible:false}};
    const abort=new AbortController(),closed=()=>{if(!reply.raw.writableEnded)abort.abort();};reply.raw.once("close",closed);
    try{return {data:await predictions.request(userId,owner.threadId,parsed.data.sourceTurnId,abort.signal,parsed.data.modelKey)};}
    catch{return {data:{text:null,sourceTurnId:parsed.data.sourceTurnId,eligible:false}};}
    finally{reply.raw.removeListener("close",closed);}
  });
  const scheduledTasks = new ScheduledTaskStore(path.join(serverConfig.dataDir, "scheduled-tasks.json"));
  app.get<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/execution-settings", async (request, reply) => {
    const userId = userIdFromRequest(request, store), owner = store.getThreadOwner(request.params.threadId);
    if (!owner || owner.userId !== userId || owner.projectId !== request.params.id) return reply.code(403).send({ error: "Thread execution settings do not belong to this user." });
    return { data: store.getThreadExecutionSettings(owner.threadId, userId) };
  });
  app.patch<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/execution-settings", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store), owner = store.getThreadOwner(request.params.threadId);
      if (!owner || owner.userId !== userId || owner.projectId !== request.params.id) return reply.code(403).send({ error: "Thread execution settings do not belong to this user." });
      const input = z.object({ sandbox: sandboxSchema, approvalPolicy: z.enum(["never", "on-request", "untrusted"]) }).strict().parse(request.body);
      await resumeThreadIfUnloaded(bridge, owner.threadId, owner.rootPath, browserMcpForThread(owner.threadId), executionSettingsOverrides(input));
      store.setThreadExecutionSettings(owner.threadId, userId, input.sandbox, input.approvalPolicy);
      return { data: input, appliesTo: "subsequent-turns" };
    } catch (error) { return reply.code(errorStatus(error) === 500 ? 400 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  registerScheduledTaskMcp(app, store, scheduledTasks);
  let scheduleTimer: ReturnType<typeof setInterval> | undefined;
  const scheduleRuleSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("once"), at: z.string().datetime(), timezone: z.string().min(1).max(128) }).strict(),
    z.object({ kind: z.literal("interval"), intervalMinutes: z.number().int(), timezone: z.string().min(1).max(128) }).strict(),
    z.object({ kind: z.enum(["daily", "weekdays"]), time: z.string(), timezone: z.string().min(1).max(128) }).strict(),
    z.object({ kind: z.literal("weekly"), time: z.string(), weekdays: z.array(z.number().int()), timezone: z.string().min(1).max(128) }).strict()
  ]);
  const scheduleCreateSchema = z.object({ title: z.string().trim().max(160).optional(), prompt: z.string().trim().min(1).max(20_000), schedule: scheduleRuleSchema, enabled: z.boolean().optional() }).strict();
  app.get<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/schedules", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store); const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      return { data: scheduledTasks.list(userId, project.id, request.params.threadId) };
    } catch (error) { return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/schedules", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store); const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      const input = scheduleCreateSchema.parse(request.body);
      const task = scheduledTasks.create({ userId, projectId: project.id, threadId: request.params.threadId, title: input.title || input.prompt.slice(0, 80), prompt: input.prompt, schedule: input.schedule as ScheduleRule, enabled: input.enabled ?? true });
      return reply.code(201).send({ data: task });
    } catch (error) { return reply.code(errorStatus(error) === 500 ? 400 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  app.patch<{ Params: { id: string; threadId: string; scheduleId: string } }>("/api/projects/:id/threads/:threadId/schedules/:scheduleId", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store); const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      const owned = scheduledTasks.list(userId, project.id, request.params.threadId).some(task => task.id === request.params.scheduleId);
      if (!owned) return reply.code(404).send({ error: "Scheduled task not found." });
      const schema = z.object({ title: z.string().trim().max(160).optional(), prompt: z.string().trim().min(1).max(20_000).optional(), schedule: scheduleRuleSchema.optional(), enabled: z.boolean().optional() }).strict();
      const previous = scheduledTasks.list(userId, project.id, request.params.threadId).find(task => task.id === request.params.scheduleId)!;
      const task = scheduledTasks.update(request.params.scheduleId, userId, schema.parse(request.body));
      return { data: task, ...(previous.history.at(-1)?.status === "queued" ? { warning: "An already queued run cannot be recalled by editing or pausing this schedule." } : {}) };
    } catch (error) { return reply.code(errorStatus(error) === 500 ? 400 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  app.delete<{ Params: { id: string; threadId: string; scheduleId: string } }>("/api/projects/:id/threads/:threadId/schedules/:scheduleId", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store); const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      const owned = scheduledTasks.list(userId, project.id, request.params.threadId).some(task => task.id === request.params.scheduleId);
      if (!owned) return reply.code(404).send({ error: "Scheduled task not found." });
      const alreadyQueued = scheduledTasks.list(userId, project.id, request.params.threadId).find(task => task.id === request.params.scheduleId)?.history.at(-1)?.status === "queued";
      scheduledTasks.delete(request.params.scheduleId, userId); return { ok: true, ...(alreadyQueued ? { warning: "An already queued run cannot be recalled by deleting its schedule." } : {}) };
    } catch (error) { return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  app.get("/api/push/key", async (request) => {
    userIdFromRequest(request, store);
    return { data: { publicKey: pushPublicKey() } };
  });
  app.post("/api/push/test", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const { threadId } = z.object({ threadId: z.string().min(1).max(128) }).strict().parse(request.body);
      if (!store.userCanAccessThread(threadId, userId)) return reply.code(403).send({ error: "无权访问此会话。" });
      const result = await sendUserPush(store, userId, { type: "test", threadId,
        projectId: store.getThreadOwner(threadId)?.projectId,
        title: "Codex 通知测试", body: "如果你看到了这条系统通知，说明此设备已收到测试推送。" });
      return { data: result };
    } catch { return reply.code(400).send({ error: "测试通知发送失败，请检查通知订阅和服务器推送链路。" }); }
  });
  app.post("/api/push/subscription", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const subscription = pushSubscriptionSchema.parse(request.body);
      validatePushEndpoint(subscription.endpoint);
      store.savePushSubscription(userId, subscription);
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.delete("/api/push/subscription", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const { endpoint } = z.object({ endpoint: z.string().url() }).parse(request.body);
      store.removePushSubscription(userId, endpoint);
      return { ok: true };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  let searchRefreshTimer: ReturnType<typeof setInterval> | undefined;
  const safelyDispatchScheduledTasks = () => {
    void dispatchScheduledTasks().catch(error => {
      console.error("[scheduled-tasks.tick.error]", error instanceof Error ? error.message : String(error));
    });
  };
  const dispatchScheduledTasks = async () => {
    for (const task of scheduledTasks.due()) {
      const dueAt = Date.parse(task.nextRunAt ?? "");
      const runId = scheduledTasks.claim(task.id, dueAt);
      if (!runId) continue;
      try {
        const owner = store.getThreadOwner(task.threadId);
        const project = store.getProject(task.projectId, task.userId);
        if (!owner || !project || owner.userId !== task.userId || owner.projectId !== task.projectId || !store.userCanAccessThread(task.threadId, task.userId, task.projectId)) throw new Error("Scheduled thread is no longer available to its owner.");
        await assertTrackedUserQuotaAvailable(bridge, store, task.userId, task.threadId);
        // Restore this owner's explicit saved execution choice on cold load
        // and native queue start; unspecified legacy tasks are not promoted.
        await resumeThreadIfUnloaded(bridge, task.threadId, owner.rootPath, browserMcpForThread(task.threadId),
          executionSettingsOverrides(store.getThreadExecutionSettings(task.threadId, task.userId)));
        const result = await queueScheduledPrompt(bridge, task, runId);
        store.touchThreadOwner(task.threadId);
        scheduledTasks.finish(task.id, runId, undefined, Date.now(), !result.queued, result.warning);
      } catch (error) {
        scheduledTasks.finish(task.id, runId, error instanceof Error ? error.message : String(error));
      }
    }
  };
  app.addHook("onReady", async () => {
    scheduleTimer = setInterval(safelyDispatchScheduledTasks, 5_000);
    scheduleTimer.unref();
    safelyDispatchScheduledTasks();
    if (!backgroundIndexing) return;
    startChatSearch();
    const refresh = () => {
      const ids = new Set(store.listUsers().flatMap(user => store.listVisibleThreadOwnersForUser(user.id).map(owner => owner.threadId)));
      const claude = getClaudeService(bridge);
      warmOwnedThreadIndexes(ids, claude ? id => claude.owns(id) : undefined);
    };
    refresh();
    searchRefreshTimer = setInterval(refresh, 15_000);
    searchRefreshTimer.unref();
  });
  app.addHook("onClose", async () => { if (searchRefreshTimer) clearInterval(searchRefreshTimer); if (scheduleTimer) clearInterval(scheduleTimer); });

  app.get<{ Querystring: { q?: string; offset?: string; limit?: string; projectId?: string } }>("/api/search/threads", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const query = normalizeSearchTerm(request.query.q);
    if (!query || query.length > 512) return reply.code(400).send({ error: "Search requires 1–512 characters." });
    const projectId = request.query.projectId;
    if (projectId && !store.getProject(projectId, userId)) return reply.code(404).send({ error: "Project not found." });
    const sideThreadIds = store.sideChats.threadIds(userId);
    const owners = store.listVisibleThreadOwnersForUser(userId).filter(owner => (!projectId || owner.projectId === projectId) && !sideThreadIds.has(owner.threadId));
    const controller = new AbortController();
    const disconnected = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", disconnected);
    try {
      return await searchChatThreads(owners, query, {
        offset: Math.max(0, Number.parseInt(request.query.offset ?? "0", 10) || 0),
        limit: Math.min(80, Math.max(1, Number.parseInt(request.query.limit ?? "30", 10) || 30))
      }, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) return reply.code(503).send({ error: error instanceof Error ? error.message : String(error) });
    } finally { reply.raw.off("close", disconnected); }
  });
  app.get<{ Params: { threadId: string }; Querystring: { q?: string; projectId?: string } }>("/api/search/threads/:threadId/hits", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const query = normalizeSearchTerm(request.query.q);
    if (!query || query.length > 512) return reply.code(400).send({ error: "Search requires 1–512 characters." });
    const owner = store.listVisibleThreadOwnersForUser(userId).find(entry => entry.threadId === request.params.threadId
      && (!request.query.projectId || entry.projectId === request.query.projectId));
    if (!owner) return reply.code(404).send({ error: "Thread not found." });
    try {
      const native = await searchChatThreadHits(owner.threadId, query);
      // A migrated (ReClaude -> native) thread renders its imported history from display.sqlite, under
      // other item and turn IDs than the native model-input copy that the index holds. Native hits inside
      // the import can never be located on the page, so search the displayed items for that part.
      const claude = getClaudeService(bridge);
      const transfer = claude && !claude.owns(owner.threadId) ? displayTransfer(claude.storage, owner.threadId, userId) : null;
      const file = transfer?.sourceRuntime === "claude-code" ? displayPath(claude!.storage, String(transfer.id)) : null;
      if (!file || !fs.existsSync(file)) return native;
      const imported = `migration-${transfer!.id}-`;
      const own = native.data.filter(hit => !hit.turnId.startsWith(imported));
      const display = await searchMigrationDisplayHits(file, owner.threadId, String(transfer!.id), query);
      return { data: [...display.data, ...own], total: display.total + own.length, indexing: native.indexing };
    }
    catch (error) { return reply.code(503).send({ error: error instanceof Error ? error.message : String(error) }); }
  });
  const publicHandoffJob = (job: HandoffJob) => ({
    id: job.id,
    status: job.status,
    phase: job.phase,
    bytesTransferred: job.bytesTransferred,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    result: job.result,
    message: job.message,
    error: job.error
  });

  const runHandoffJob = async (job: HandoffJob) => {
    let workDir: string | null = null;
    try {
      const source = handoffSourceSettings();
      job.phase = "connecting";
      job.updatedAt = new Date().toISOString();
      const received = await receiveHandoffArchiveFromSource(job.userId, source, (bytes) => {
        job.phase = "transferring";
        job.bytesTransferred = bytes;
        job.updatedAt = new Date().toISOString();
      });
      workDir = received.workDir;
      job.phase = "extracting";
      job.updatedAt = new Date().toISOString();
      const extractedDirectory = path.join(workDir, "extracted");
      await extractHandoffArchive(received.archivePath, extractedDirectory);
      job.phase = "importing";
      job.updatedAt = new Date().toISOString();
      const result = await importHandoffArchive(store, bridge, job.userId, extractedDirectory);
      if (result.sourceSessionCount === 0) {
        throw new Error(`${source.label} 上没有用户「${job.userId}」的可迁移会话。`);
      }
      job.result = result;
      job.status = "completed";
      job.phase = "completed";
      job.message = handoffResultMessage(result);
    } catch (error) {
      job.status = "failed";
      job.phase = "failed";
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      job.updatedAt = new Date().toISOString();
      if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
      handoffInFlightUsers.delete(job.userId);
      if (handoffJobIdsByUser.get(job.userId) === job.id) handoffJobIdsByUser.delete(job.userId);
    }
  };

  // Authenticated deployment probe (maintenance scripts read ok, branchImplementation
  // and codexPendingApprovals). Server paths and file-access policy are not exposed;
  // the public liveness/readiness probe is GET /healthz.
  app.get("/api/health", async (request) => ({
    ok: true,
    branchImplementation: "load-balanced-native-v3",
    codexPendingApprovals: bridge.getPendingServerRequests().length,
    systemDirectoryPickerAvailable: systemDirectoryPickerAvailableForRequest(request),
    threadContextFeatureEnabled,
    defaults
  }));

  app.get("/api/models", async (request,reply) => {
    reply.header("Cache-Control","private, no-store");
    const userId=userIdFromRequest(request,store);
    // Return the cached catalogue immediately. CLI discovery can take 30s;
    // it must not hold up the shared model menu (including GPT and Ark).
    void claudeService?.bindings.refreshModels(userId).catch(error => {
      request.log.warn({ err: error }, "Claude model catalogue refresh failed");
    });
    const profiles=claudeService?.profiles(userId)??[];
    return {
    data: [...availableModelProfiles(), ...(profiles.length ? profiles : claudePendingProfiles())],
    reclaudeQuota: getClaudeService(bridge)?.storage.quota(),
    defaultModel: newConversationDefaults.model,
    defaultReasoningEffort: newConversationDefaults.reasoningEffort
  };});

  app.get<{ Querystring: { refresh?: string } }>("/api/reclaude/usage", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const service = getClaudeService(bridge);
    if (!service) return reply.code(404).send({ error: "ReClaude 尚未配置。" });
    const userId = userIdFromRequest(request, store);
    // ReclaudeUsageStatus has no top-level updatedAt, so the former `cached?.updatedAt` guard was
    // always false and every poll awaited refreshNativeUsage (a native Claude `/usage` subprocess,
    // 3-7 s, once per binding every 5 min; concurrent polls queued on it). Serve the snapshot once
    // every visible account has data and refresh in the background; the first load still waits.
    const cached = service.usageStatus(userId);
    const hasSnapshot = cached.accounts.length > 0
      && cached.accounts.every(account => account.state !== "unknown" || account.windows.length > 0);
    if (request.query?.refresh !== "true" && hasSnapshot) {
      void service.refreshNativeUsage(userId).catch(() => {});
      return { data: cached };
    }
    await service.refreshNativeUsage(userId);
    return { data: service.usageStatus(userId) };
  });

  app.get("/api/reclaude/authorization", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!claudeService) return { data: { enabled: false, organizations: [], operation: null } };
    return { data: claudeService.authorization.status(userIdFromRequest(request, store)) };
  });
  app.get("/api/reclaude/organizations", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!claudeService) return { data: { enabled: false, organizations: [], operation: null } };
    try { return { data: await claudeService.authorization.refreshOrganizations(userIdFromRequest(request, store)) }; }
    catch (error) { return reply.code(error instanceof AppError && error.code === "runtime_forbidden" ? 403 : 409).send({ error: error instanceof AppError ? error.message : "组织列表暂不可用。" }); }
  });
  app.get<{Params:{threadId:string};Querystring:{start?:string;end?:string}}>("/api/threads/:threadId/history-image",async(request,reply)=>{
    const user=userIdFromRequest(request,store),id=request.params.threadId;
    if(!store.userCanAccessThread(id,user))return reply.code(403).send({error:'无权查看此会话的原图。'});
    try{
    let file:string|null=null;
    if(claudeService?.owns(id)){
      const hasTransfers=claudeService.storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_transfers'").get();
      const found=hasTransfers&&claudeService.storage.db.prepare("SELECT body FROM runtime_transfers WHERE json_extract(body,'$.targetThreadId')=? AND json_extract(body,'$.phase')='completed' AND json_extract(body,'$.sourceRuntime')='codex' LIMIT 1").get(id);
      if(found){const transfer=JSON.parse(String(found.body));const expected=path.join(fs.realpathSync(claudeService.config.storageDirectory),'transfers',transfer.id,'source.jsonl');if(transfer.userId===user&&transfer.archive&&fs.realpathSync(transfer.archive)===expected)file=expected;}
    }else file=await findThreadJsonlPathById(id);
    if(!file)return reply.code(404).send({error:'原图来源暂不可用。'});
      const image=await historyImageStream(file,Number(request.query.start),Number(request.query.end));
      reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox").header('Content-Disposition',`inline; filename="history-image.${image.mime.split('/')[1]}"`).type(image.mime);
      return reply.send(image.stream);
    }catch{return reply.code(400).send({error:'原图位置或编码无法确认，历史未修改。'});}
  });
  app.post<{Body:{orgId?:string;requestId?:string;action?:unknown;syncHistory?:unknown}}>("/api/reclaude/authorization/start", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (request.headers["sec-fetch-site"] === "cross-site") return reply.code(403).send({error:"请从当前网页发起认证。"});
    if (!claudeService) return reply.code(404).send({error:"ReClaude 尚未配置。"});
    try {
      const body = request.body ?? {};
      if (typeof body.orgId !== "string" || typeof body.requestId !== "string") return reply.code(400).send({error:"缺少组织或认证请求标识。"});
      if (body.action !== undefined && body.action !== "reauthenticate" && body.action !== "bind" && body.action !== "use") return reply.code(400).send({ error: "组织操作无效。" });
      if (body.syncHistory !== undefined && typeof body.syncHistory !== "boolean") return reply.code(400).send({ error: "历史同步选项无效。" });
      return { data: claudeService.authorization.start(userIdFromRequest(request, store), body.orgId, body.requestId, body.action, body.syncHistory) };
    } catch (error) {
      const known = error instanceof AppError;
      return reply.code(known && error.code === "runtime_forbidden" ? 403 : known && error.code === "invalid_request" ? 400 : 409)
        .send({error:known ? error.message : "ReClaude 认证暂未启动，请稍后重试。",code:known ? error.code : "reclaude_auth_failed"});
    }
  });
  app.post<{Body:{id?:string}}>("/api/reclaude/authorization/cancel", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (request.headers["sec-fetch-site"] === "cross-site") return reply.code(403).send({error:"请从当前网页操作认证。"});
    if (!claudeService) return reply.code(404).send({error:"ReClaude 尚未配置。"});
    try {
      if (typeof request.body?.id !== "string") return reply.code(400).send({error:"缺少认证请求标识。"});
      return {data:claudeService.authorization.cancel(userIdFromRequest(request, store), request.body.id)};
    } catch (error) {
      return reply.code(error instanceof AppError && error.code === "runtime_forbidden" ? 403 : 409)
        .send({error:error instanceof AppError ? error.message : "暂未能取消认证，请稍后重试。"});
    }
  });

  app.get<{ Querystring: { refresh?: string } }>("/api/codex/quota", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      return { data: await readCachedCodexQuota(bridge, request.query.refresh === "true") };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Querystring: { model?: string; serviceTier?: string } }>("/api/codex/new-thread-route", (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const userId = loginUserIdFromRequest(request);
    const model = typeof request.query.model === "string" && request.query.model.trim() || newConversationDefaults.model;
    try {
      if (isReclaudeModel(model)) return { data: null };
      const { serviceTier } = requestedServiceTier(request.query.serviceTier);
      assertRuntimeModel(bridge, userId, { model });
      return { data: isAccountPoolBridge(bridge)
        ? bridge.getNewThreadAccount(model, serviceTier, allowedAccountForUser(userId))
        : { id: serverConfig.leaderboardAccountLabel, label: serverConfig.leaderboardAccountLabel, health: "ready" } };
    } catch {
      return { data: null };
    }
  });

  app.get<{ Querystring: { refresh?: string; threadId?: string } }>("/api/codex/account-pool", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      if (!isAccountPoolBridge(bridge)) {
        const quota = await readCachedCodexQuota(bridge, request.query.refresh === "true");
        return {
          data: {
            strategy: "single-account",
            accounts: [{
              id: serverConfig.leaderboardAccountLabel,
              label: serverConfig.leaderboardAccountLabel,
              health: "ready",
              selectedForNewThreads: true,
              assignedThreadCount: 0,
              activeRequests: 0,
              lastError: null,
              lastCheckedAt: quota.updatedAt,
              quota
            }],
            updatedAt: new Date().toISOString()
          }
        };
      }
      // Answer from the shared snapshot; refresh=true/retry only schedule a background re-read
      // (60 s per account) and the response says so via `refreshing` and per-account times.
      const { accounts: snapshots, refreshing } = await bridge.readAccountPool(
        request.query.refresh === "true" ? "refresh" : request.query.refresh === "retry" ? "retry" : "cached");
      const threadId = request.query.threadId?.trim();
      const currentThreadAccount = bridge.getKnownThreadAccount(threadId);
      const owner = threadId ? store.getThreadOwner(threadId) : null;
      const currentThreadHasBranchNotice = Boolean(threadId && owner && store.getThreadBranchNotice(
        userIdFromRequest(request, store), owner.projectId, threadId, true
      ));
      return {
        data: {
          strategy: "highest-remaining-then-credits-sticky-thread",
          currentThreadAccountId: currentThreadAccount?.id ?? null,
          currentThreadHasBranchNotice,
          currentThreadAccountLabel: currentThreadAccount?.label ?? null,
          accounts: snapshots.map((entry) => ({
            id: entry.id,
            label: entry.label,
            kind: entry.kind,
            health: entry.health,
            selectedForNewThreads: entry.selectedForNewThreads,
            routingBlocked: entry.routingBlocked ?? false,
            routingBlockedReason: entry.routingBlockedReason ?? null,
            refreshing: entry.refreshing ?? false,
            quotaLogout: entry.quotaLogout,
            assignedThreadCount: entry.assignedThreadCount,
            activeRequests: entry.activeRequests,
            lastError: entry.lastError,
            lastCheckedAt: entry.lastCheckedAt,
            limitsUpdatedAt: entry.limitsUpdatedAt ?? null,
            quota: sanitizeCodexQuota(entry.account, entry.limits, entry.usage, entry.errors)
          })),
          refreshing,
          updatedAt: new Date().toISOString()
        }
      };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Querystring: { refresh?: string; local?: string } }>("/api/codex/leaderboard", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const forceRefresh = request.query.refresh === "true";
      if (!forceRefresh && leaderboardCache && leaderboardCache.expiresAt > Date.now()) {
        return { data: presentLeaderboard(leaderboardCache.data) };
      }
      // A token refresh must not wait for every provider's auth/quota probes.
      // The quota bridge refreshes its own cached snapshot independently.
      const sources = await leaderboardAccountSources(bridge, false);
      // Never merge peer boards into the normal endpoint. A peer can expose
      // historical JSONL records for the same login, which is useful for an
      // audit but misleading as a current-service quota view.
      const refresh=readCachedCodexLeaderboard(sources, store, forceRefresh, false,claudeService?.config.storageDirectory);
      let timer:ReturnType<typeof setTimeout>|undefined;
      const data=await Promise.race([refresh,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),2000);})]).finally(()=>{if(timer)clearTimeout(timer);});
      if(data)return {data:presentLeaderboard(data)};
      const window=apiLeaderboardCycleWindow(sources.filter(contributesLeaderboardQuota).map(s=>({resetAt:s.quota.rateLimits?.primary?.resetsAt??null,resetWindowMins:s.quota.rateLimits?.primary?.windowDurationMins??null})),Math.floor(Date.now()/1000));
      const boards=[];
      for(const source of sources)boards.push(await readCodexLeaderboard(source,store,window,false,true));
      const cached=mergeClaudeTokens(boards,sources,cachedClaudeBilling(claudeService?.config.storageDirectory),window);
      cached.errors=[...new Set([...cached.errors,"完整统计正在后台更新，当前显示已缓存用量"] )];
      return {data:presentLeaderboard(cached)};
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Querystring: { refresh?: string } }>("/api/codex/tracked-quota", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      return { data: await readTrackedQuotaUsage(bridge, store, request.query.refresh === "true") };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Querystring: { projectId?: string; reload?: string } }>("/api/codex/skills", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = request.query.projectId ? store.getProject(request.query.projectId, userId) : null;
      if (request.query.projectId && !project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      const result = await bridge.request("skills/list", {
        cwds: project ? [project.rootPath] : undefined,
        forceReload: request.query.reload === "true"
      }, 30_000);
      return sanitizeSkillsList(result);
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/mcp-status", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project || !store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      const result = await bridge.request("mcpServerStatus/list", {
        threadId: request.params.threadId,
        detail: "toolsAndAuthOnly",
        limit: 100
      }, 30_000);
      return sanitizeMcpServerStatus(result);
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { threadId?: string } }>("/api/projects/:id/hooks", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) return reply.code(404).send({ error: "Project not found." });
    if (request.query.threadId && !store.userCanAccessThread(request.query.threadId, userId, project.id)) {
      return reply.code(404).send({ error: "Thread not found." });
    }
    try {
      const entry = await listHooksForProject(bridge, project, request.query.threadId);
      const grants = store.getProjectHookTrust(userId, project.id);
      return { data: {
        hooks: entry.hooks.map(hook => ({
          key: String(hook.key ?? ""), eventName: String(hook.eventName ?? ""),
          handlerType: String(hook.handlerType ?? ""), source: String(hook.source ?? ""),
          pluginId: typeof hook.pluginId === "string" ? hook.pluginId : null,
          enabled: hook.enabled === true, isManaged: hook.isManaged === true,
          trustStatus: String(hook.trustStatus ?? "unknown"),
          matcher: typeof hook.matcher === "string" ? hook.matcher : null,
          trustable: !hook.isManaged && isProjectLocalHook(project.rootPath, hook.sourcePath),
          currentHash: isProjectLocalHook(project.rootPath, hook.sourcePath) && typeof hook.currentHash === "string" ? hook.currentHash : null,
          command: isProjectLocalHook(project.rootPath, hook.sourcePath) && typeof hook.command === "string" ? hook.command : null,
          userTrusted: Boolean(hook.key && hook.currentHash && isProjectLocalHook(project.rootPath, hook.sourcePath) && grants.get(hook.key) === hook.currentHash)
        })),
        warnings: entry.warnings.map(String),
        errors: entry.errors.map(error => String(error.message ?? ""))
      } };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/hooks", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) return reply.code(404).send({ error: "Project not found." });
    try {
      const userRoot = fs.realpathSync(path.join(userWorkspaceRoot, userId));
      const managedRoot = path.join(userWorkspaceRoot, ".codex-web-worktrees");
      const root = fs.realpathSync(project.rootPath);
      if (root !== userRoot && !root.startsWith(`${userRoot}${path.sep}`) && !root.startsWith(`${managedRoot}${path.sep}`)) {
        return reply.code(403).send({ error: "只能在自己的工作区中新增项目 Hook。" });
      }
      const input = z.object({
        eventName: z.enum(["SessionStart", "Stop", "PreToolUse", "PostToolUse"]),
        matcher: z.string().trim().max(120).optional(),
        command: z.string().trim().min(1).max(1000)
      }).parse(request.body);
      const hookDir = path.join(root, ".codex");
      const hookFile = path.join(hookDir, "hooks.json");
      if (fs.existsSync(hookDir) && (fs.lstatSync(hookDir).isSymbolicLink() || !fs.lstatSync(hookDir).isDirectory())) {
        return reply.code(400).send({ error: ".codex 不是普通目录。" });
      }
      if (fs.existsSync(hookFile) && (fs.lstatSync(hookFile).isSymbolicLink() || !fs.lstatSync(hookFile).isFile())) {
        return reply.code(400).send({ error: "hooks.json 不是普通文件。" });
      }
      const config = fs.existsSync(hookFile) ? JSON.parse(fs.readFileSync(hookFile, "utf8")) as Record<string, unknown> : {};
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("现有 hooks.json 格式不是对象，未修改文件。");
      const hooks = config.hooks === undefined ? {} : config.hooks;
      if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) throw new Error("现有 hooks.json 的 hooks 字段无效，未修改文件。");
      const groups = (hooks as Record<string, unknown>)[input.eventName] ?? [];
      if (!Array.isArray(groups)) throw new Error("现有 Hook 事件格式无效，未修改文件。");
      const command = input.command;
      const matcher = input.matcher || (input.eventName === "PreToolUse" || input.eventName === "PostToolUse" ? "Bash" : undefined);
      const group = { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: 30 }] };
      fs.mkdirSync(hookDir, { recursive: true, mode: 0o700 });
      const next = { ...config, hooks: { ...hooks, [input.eventName]: [...groups, group] } };
      const temporary = path.join(hookDir, `hooks.json.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, hookFile);
      } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      return reply.code(201).send({ ok: true, path: hookFile });
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string }; Querystring: { threadId?: string } }>("/api/projects/:id/hooks/trust", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) return reply.code(404).send({ error: "Project not found." });
    if (request.query.threadId && !store.userCanAccessThread(request.query.threadId, userId, project.id)) {
      return reply.code(404).send({ error: "Thread not found." });
    }
    try {
      const input = z.object({ key: z.string().min(1).max(1000), currentHash: z.string().min(1).max(256), trusted: z.boolean() }).parse(request.body);
      const listed = await listHooksForProject(bridge, project, request.query.threadId);
      const hook = listed.hooks.find(item => item.key === input.key && item.currentHash === input.currentHash);
      if (!hook || hook.isManaged || !isProjectLocalHook(project.rootPath, hook.sourcePath)) {
        return reply.code(400).send({ error: "该 Hook 已变化或不属于当前工作区，不能授予信任。" });
      }
      store.setProjectHookTrust(userId, project.id, input.key, input.trusted ? input.currentHash : null);
      return { ok: true };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/users", async (request) => {
    const user = currentUserFromRequest(request, store);
    return {
      data: [user],
      defaultUserId: user.id,
      lockedToLoginUser: true
    };
  });

  app.post("/api/users", async (_request, reply) => {
    return reply.code(403).send({ error: "用户已绑定为当前登录姓名，不允许添加或切换到其他用户。" });
  });

  app.delete<{ Params: { id: string } }>("/api/users/:id", async (_request, reply) => {
    return reply.code(403).send({ error: "用户已绑定为当前登录姓名，不允许删除或切换到其他用户。" });
  });

  app.get("/api/settings/local-send", async (request) => {
    const userId = userIdFromRequest(request, store);
    return {
      data: settingsForCurrentAccessDevice(store.getLocalSendSettings(userId), request, userId),
      detectedClientHost: requestClientHost(request)
    };
  });

  app.patch("/api/settings/local-send", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const input = localSendSettingsSchema.parse(request.body);
      return { data: store.updateLocalSendSettings(userId, input) };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/settings/local-send/test", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      // Saved host takes precedence; the browser source IP is used only for an
      // intentionally blank host setting.
      const data = await testLocalSendSettingsViaSsh(settingsForCurrentAccessDevice(store.getLocalSendSettings(userId), request, userId));
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/handoff/from-4090-left", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const existingJobId = handoffJobIdsByUser.get(userId);
    const existingJob = existingJobId ? handoffJobs.get(existingJobId) : undefined;
    if (existingJob?.status === "running") return reply.code(202).send({ data: publicHandoffJob(existingJob) });
    const now = new Date().toISOString();
    const job: HandoffJob = {
      id: `handoff-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`,
      userId,
      status: "running",
      phase: "connecting",
      bytesTransferred: 0,
      startedAt: now,
      updatedAt: now
    };
    handoffJobs.set(job.id, job);
    handoffJobIdsByUser.set(userId, job.id);
    handoffInFlightUsers.add(userId);
    void runHandoffJob(job);
    return reply.code(202).send({ data: publicHandoffJob(job) });
  });

  app.get<{ Params: { jobId: string } }>("/api/handoff/from-4090-left/status/:jobId", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const job = handoffJobs.get(request.params.jobId);
    if (!job || job.userId !== userId) {
      return reply.code(404).send({ error: "迁移任务不存在或已过期。" });
    }
    return { data: publicHandoffJob(job) };
  });

  app.post("/api/handoff/from-source", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    if (handoffInFlightUsers.has(userId)) {
      return reply.code(409).send({ error: "该用户的会话迁移正在进行，请等待完成。" });
    }
    handoffInFlightUsers.add(userId);
    let workDir: string | null = null;
    try {
      const source = parseHandoffSourceFromBody(request.body);
      const received = await receiveHandoffArchiveFromSource(userId, handoffSourceSettings(source));
      workDir = received.workDir;
      const extractedDirectory = path.join(workDir, "extracted");
      await extractHandoffArchive(received.archivePath, extractedDirectory);
      const data = await importHandoffArchive(store, bridge, userId, extractedDirectory);
      if (data.sourceSessionCount === 0) {
        return reply.code(404).send({
          error: `${source.label} 上没有用户「${userId}」的可迁移会话，无法迁移。`,
          data
        });
      }
      return { data, message: handoffResultMessage(data) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const conflict = /目标端.*(其他用户|内容不同|不是普通文件)|正在进行/.test(message);
      const unavailable = /尚未配置|ssh exit|会话导出失败|未返回迁移包/.test(message);
      return reply.code(conflict ? 409 : unavailable ? 502 : 500).send({ error: message });
    } finally {
      handoffInFlightUsers.delete(userId);
      if (workDir) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  });

  app.get("/api/projects", async (request) => {
    const userId = userIdFromRequest(request, store);
    const projects = ensureProjectsForUser(store, userId);
    return {
      data: projects,
      projectRoot: ensureUserWorkspaceDirectory(userId),
      allowOutsideProjectRoot: false,
      systemDirectoryPickerAvailable: false,
      threadContextFeatureEnabled
    };
  });

  app.get<{ Querystring: { path?: string } }>("/api/system/directories", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const rootPath = ensureUserWorkspaceDirectory(userId);
      const data = listBrowsableDirectories(request.query.path, rootPath, { allowOutsideRoot: false });
      if (data.rootPath !== rootPath) throw new PathPolicyError("Directory path must stay in the personal workspace.");
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/system/directories", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const input = createWorkspaceDirectorySchema.parse(request.body);
      const name = input.name.trim();
      if (!name || name === "." || name === ".." || /[\\/\u0000-\u001f\u007f]/.test(name)) {
        throw new PathPolicyError("请输入文件夹名称，不能包含路径分隔符、控制字符或使用 . 和 ..。");
      }
      const rootPath = ensureUserWorkspaceDirectory(userId);
      const parent = listBrowsableDirectories(input.parentPath, rootPath, { allowOutsideRoot: false });
      if (parent.rootPath !== rootPath || !isWithinDirectory(rootPath, parent.currentPath)) {
        throw new PathPolicyError("Parent directory must stay inside the personal workspace.");
      }
      assertNoSymlinkPath(rootPath, parent.currentPath);
      const target = path.join(parent.currentPath, name);
      assertNoSymlinkPath(rootPath, target);
      fs.mkdirSync(target, { recursive: false, mode: 0o700 });
      assertNoSymlinkPath(rootPath, target);
      const canonicalTarget = fs.realpathSync(target);
      if (!isWithinDirectory(rootPath, canonicalTarget) || canonicalTarget !== target) {
        throw new PathPolicyError("Created directory must stay inside the personal workspace.");
      }
      return reply.code(201).send({ data: { path: canonicalTarget } });
    } catch (error) {
      const exists = (error as NodeJS.ErrnoException)?.code === "EEXIST";
      return reply.code(exists ? 409 : errorStatus(error)).send({ error: exists ? "已存在同名文件夹。" : error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/system/select-directory", async (_request, reply) => reply.code(501).send({
    error: "system-directory-picker-unavailable",
    message: "Native directory selection is disabled; use the personal workspace directory picker."
  }));

  app.post("/api/projects", async (request, reply) => {
    try {
      const input = createProjectSchema.parse(request.body);
      assertRuntimeModel(bridge, userIdFromRequest(request, store), input);
      const userId = userIdFromRequest(request, store);
      if (!store.getUser(userId)) {
        return reply.code(404).send({ error: "User not found." });
      }
      const rootPath = ensureUserWorkspaceProjectDirectory(userId, input.rootPath, Boolean(input.createDirectory));
      const existingProject = store.getProjectByRootPath(rootPath, userId);
      if (existingProject) {
        return { data: existingProject };
      }

      if (input.gitInit && !fs.existsSync(`${rootPath}/.git`)) {
        execFileSync("git", ["init"], { cwd: rootPath, stdio: "ignore" });
      }

      const project = store.createProject({ ...input, rootPath, userId });
      return reply.code(201).send({ data: project });
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string } }>("/api/projects/:id/git-repositories", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const source = store.getProject(request.params.id, userId);
    if (!source) return reply.code(404).send({ error: "Project not found." });
    try {
      const roots = await discoverGitRepositories(source.rootPath);
      return { data: roots.map(rootPath => ({ rootPath, name: path.basename(rootPath) })) };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/worktrees", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const source = store.getProject(request.params.id, userId);
    if (!source) return reply.code(404).send({ error: "Project not found." });
    try {
      const input = createWorktreeSchema.parse(request.body ?? {});
      const repositoryRoot = assertRepositoryWithinProject(source.rootPath, input.repositoryPath ?? source.rootPath);
      const token = randomUUID();
      // Keep the child outside the source repository so Git never sees it as
      // an untracked nested checkout. Project ids are server-generated UUIDs.
      const parent = path.join(userWorkspaceRoot, ".codex-web-worktrees", source.id);
      const { rootPath: worktreePath, branch } = await createManagedWorktree(repositoryRoot, parent, token);
      try {
        const project = store.createProject({
          name: input.name || `${path.basename(repositoryRoot)} · 独立工作树`, rootPath: worktreePath, userId,
          defaultModel: source.defaultModel, defaultReasoningEffort: source.defaultReasoningEffort,
          defaultSandbox: source.defaultSandbox, defaultApprovalPolicy: source.defaultApprovalPolicy
        });
        return reply.code(201).send({ data: project, branch, sourceProjectId: source.id, repositoryRoot });
      } catch (error) {
        await removeManagedWorktree(repositoryRoot, worktreePath);
        throw error;
      }
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    try {
      const input = updateProjectSchema.parse(request.body);
      assertRuntimeModel(bridge, userIdFromRequest(request, store), input);
      const project = store.updateProject(request.params.id, input, userIdFromRequest(request, store));
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      return { data: project };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const deleted = store.deleteProject(request.params.id, userIdFromRequest(request, store));
    if (!deleted) {
      return reply.code(404).send({ error: "Project not found." });
    }
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/projects/:id/files/preview", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found." });
    }
    if (!request.query.path) {
      return reply.code(400).send({ error: "File path is required." });
    }

    try {
      const target = resolveProjectFilePath(project.rootPath, request.query.path, {
        allowOutsideRoot: serverConfig.allowOutsideProjectRoot,
        allowLegacyUploadRoots: [uploadRoot],
        uploadOwner: uploadOwnerRestriction(userId)
      });
      const stat = fs.statSync(target.filePath);
      if (!stat.isFile()) {
        return reply.code(400).send({ error: "Path is not a file." });
      }
      reply.header("X-Content-Type-Options", "nosniff");

      const kind = fileKind(target.filePath);
      let content: string | undefined;
      if (kind === "markdown" || kind === "text") {
        const handle = fs.openSync(target.filePath, "r");
        try {
          const buffer = Buffer.allocUnsafe(Math.min(maxPreviewBytes, stat.size));
          const bytes = fs.readSync(handle, buffer, 0, buffer.length, 0);
          content = buffer.subarray(0, bytes).toString("utf8");
        } finally { fs.closeSync(handle); }
      }
      return {
        data: {
          name: path.basename(target.filePath),
          path: target.filePath,
          relativePath: target.relativePath,
          line: target.line,
          size: stat.size,
          kind,
          mime: mimeTypeForPath(target.filePath),
          rawUrl: rawFileUrl(project.id, target.relativePath),
          truncated: stat.size > maxPreviewBytes,
          content
        }
      };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/projects/:id/files/raw", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found." });
    }
    if (!request.query.path) {
      return reply.code(400).send({ error: "File path is required." });
    }

    try {
      const target = resolveProjectFilePath(project.rootPath, request.query.path, {
        allowOutsideRoot: serverConfig.allowOutsideProjectRoot,
        allowLegacyUploadRoots: [uploadRoot],
        uploadOwner: uploadOwnerRestriction(userId)
      });
      const stat = fs.statSync(target.filePath);
      if (!stat.isFile()) {
        return reply.code(400).send({ error: "Path is not a file." });
      }
      const filename = path.basename(target.filePath);
      return reply
        .headers(rawFileSecurityHeaders(target.filePath))
        .type(mimeTypeForPath(target.filePath))
        .header("Content-Length", String(stat.size))
        .header("Content-Disposition", inlineContentDisposition(filename))
        .send(fs.createReadStream(target.filePath));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/files/send-local", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found." });
    }

    try {
      const input = sendLocalFileSchema.parse(request.body);
      const target = resolveProjectFilePath(project.rootPath, input.path, {
        allowOutsideRoot: serverConfig.allowOutsideProjectRoot,
        uploadOwner: uploadOwnerRestriction(userId)
      });
      const stat = fs.statSync(target.filePath);
      if (!stat.isFile()) {
        return reply.code(400).send({ error: "Path is not a file." });
      }
      const result = await sendFileToLocalViaSsh(settingsForCurrentAccessDevice(store.getLocalSendSettings(userId), request, userId), target.filePath, input.destinationPath);
      return {
        data: {
          sourcePath: target.filePath,
          relativePath: target.relativePath,
          name: path.basename(target.filePath),
          size: stat.size,
          ...result
        }
      };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/projects/:id/files/upload", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found." });
    }

    const saved: Array<Awaited<ReturnType<typeof saveMultipartFile>> & { uploadDir: string }> = [];
    try {
      const batchDirectory = uploadBatchDirectory(userId);
      try {
        for await (const part of request.files({ limits: { fileSize: UPLOAD_MAX_FILE_BYTES, files: UPLOAD_MAX_FILES } })) {
          const file = await saveMultipartFile(project.rootPath, batchDirectory, part);
          saved.push({
            ...file,
            uploadDir: batchDirectory,
            rawUrl: rawFileUrl(project.id, file.relativePath)
          });
        }
      } catch (error) {
        // The client reports the whole batch as failed: do not leave its earlier or truncated files behind.
        for (const file of saved) fs.rmSync(file.path, { force: true });
        throw error;
      }
      if (!saved.length) {
        return reply.code(400).send({ error: "No files were uploaded." });
      }
      return reply.code(201).send({ data: saved });
    } catch (error) {
      const limit = uploadLimitMessage(error);
      if (limit) return reply.code(413).send({ error: limit });
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { archived?: string; search?: string; fast?: string } }>(
    "/api/projects/:id/threads",
    async (request, reply) => {
      const project = store.getProject(request.params.id, userIdFromRequest(request, store));
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }

      try {
        const userId = userIdFromRequest(request, store);
        // Every workspace is a strict ownership boundary.  In particular,
        // sessions imported into `codex1 迁移会话` must never leak into the
        // personal `我的工作区` list for the same user.
        const ownedThreadIds = store.ownedThreadIds(userId, project.id);
        const sideThreadIds = store.sideChats.threadIds(userId, project.id);
        for (const id of sideThreadIds) ownedThreadIds.delete(id);
        const locallyArchivedIds = store.locallyArchivedThreadIds(userId, project.id);
        // Native archive moves/metadata are also authoritative. The fast JSONL
        // summary path must not resurrect them merely because Web flags lag.
        const nativeArchiveIndex=await readArchivedThreadIndex(threadHistoryRuntimeHomes(),ownedThreadIds);
        const decisions=store.explicitThreadArchiveDecisions(userId,project.id);
        const nativeArchives=nativeArchiveIndex.data.filter(item=>{
          const decision=decisions.get(item.id);
          return ownedThreadIds.has(item.id)&&!(decision&&!decision.archived&&decision.at>=Number(item.updatedAt??0));
        });
        for(const item of nativeArchives)locallyArchivedIds.add(item.id);
        const hiddenThreadIds=[...new Set([...locallyArchivedIds,...store.unusedThreadIds(userId,project.id),...sideThreadIds])];
        reply.header('Cache-Control','no-store');
        const searchTerm = normalizeSearchTerm(request.query.search);
        if (searchTerm) {
          const owners = store.listVisibleThreadOwnersForUser(userId).filter(owner => owner.projectId === project.id && !locallyArchivedIds.has(owner.threadId) && !sideThreadIds.has(owner.threadId));
          const result = await searchChatThreads(owners, searchTerm, { limit: 80 });
          return {
            ...result,
            hiddenThreadIds,
            data: sortThreadsForUser(store, userId, result.data, threadAccounts),
            nextCursor: null,
            backwardsCursor: null
          };
        }
        const archived = request.query.archived === "true";
        if (archived) {
          const index=nativeArchiveIndex;
          let native=nativeArchives as unknown[];
          // Old runtimes without a usable state index get a bounded, DB-only
          // fallback. Never request JSONL scanning/repair for this dialog.
          if (!index.available && !locallyArchivedIds.size) {
            let timer:ReturnType<typeof setTimeout>|undefined;
            try {
              const result=await Promise.race([
                bridge.request("thread/list",{limit:500,archived:true,searchTerm:null,useStateDbOnly:true},5_000),
                new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("归档列表读取超时，请稍后重试。")),5_000);})
              ]);
              native=Array.isArray(asRecord(result).data)?asRecord(result).data as unknown[]:[];
            } finally {if(timer)clearTimeout(timer);}
          }
          const data=new Map<string,unknown>();
          for(const item of native){const id=threadIdFromListItem(item);if(id&&ownedThreadIds.has(id)){
            data.set(id,item);store.setThreadLocallyArchived(id,userId,project.id,true,false);
          }}
          // Web archive flags remain authoritative if native metadata lags.
          // Owner metadata is enough for a restore entry: no full-history load.
          for(const id of locallyArchivedIds){
            if(data.has(id))continue;
            const owner=store.getThreadOwner(id);
            if(owner&&owner.userId===userId&&owner.projectId===project.id)data.set(id,{
              id,name:owner.displayName||"未命名会话",cwd:owner.rootPath,createdAt:owner.createdAt,updatedAt:owner.updatedAt
            });
          }
          return {data:sortThreadsForUser(store,userId,[...data.values()],threadAccounts),nextCursor:null,backwardsCursor:null,
            archiveIndexIncomplete:index.incomplete||(!index.available&&locallyArchivedIds.size>0)};
        }
        const fast = request.query.fast !== "false" && !archived;
        const visibleOwnedThreadIds=new Set([...ownedThreadIds].filter(id=>!locallyArchivedIds.has(id)));
        const claudeThreads = getClaudeService(bridge);
        const isClaudeThread = claudeThreads ? (id: string) => claudeThreads.owns(id) : undefined;
        if (backgroundIndexing) warmOwnedThreadIndexes(visibleOwnedThreadIds, isClaudeThread);
        if (fast) {
          // With any Claude thread present this fast path can never complete (it has no Codex
          // file to summarise) and the list falls through to the app-server path below; do not
          // spend a full sessions-tree walk per request discovering that again.
          const summaries = isClaudeThread && [...visibleOwnedThreadIds].some(isClaudeThread)
            ? null
            : await readOwnedThreadSummariesFromJsonl(visibleOwnedThreadIds);
          if (summaries) {
            return {
              data: sortThreadsForUser(store, userId, [...summaries, ...(getClaudeService(bridge)?.list(userId, project.id) ?? []).filter(row => visibleOwnedThreadIds.has(row.id))], threadAccounts),
              hiddenThreadIds,
              nextCursor: null,
              backwardsCursor: null
            };
          }
        }
        const listParams = {
          // Query global summaries, then strictly filter by per-user ownership.
          // This includes historical sessions whose cwd predates the workspace move.
          limit: THREAD_LIST_PAGE_SIZE,
          sortKey: "updated_at",
          sortDirection: "desc",
          archived,
          // Empty string forces app-server to scan and repair JSONL metadata; null can miss recent cwd-matched threads.
          // We do fuzzy matching after ownership filtering so app-server search cannot hide owned threads unexpectedly.
          searchTerm: fast ? null : "",
          useStateDbOnly: fast
        };
        let result;
        try {
          result = await listAllCodexThreads(bridge, listParams);
        } catch (error) {
          // A just-archived thread is already recorded locally. Keep its
          // restore entry available while app-server's account list recovers.
          if (!archived || !locallyArchivedIds.size) throw error;
          result = { data: [], nextCursor: null, backwardsCursor: null };
        }
        const nativeData = await filterOwnedThreadList(bridge, result.data, archived?ownedThreadIds:visibleOwnedThreadIds, "", !archived);
        if (archived) {
          for (const item of nativeData) {
            const threadId = threadIdFromListItem(item);
            if (threadId) {
              store.setThreadLocallyArchived(threadId, userId, project.id, true);
              locallyArchivedIds.add(threadId);
            }
          }
        }
        let data = nativeData.filter(item => archived || !locallyArchivedIds.has(threadIdFromListItem(item) ?? ""));
        const listedIds = new Set(data.map(threadIdFromListItem));
        data.push(...(getClaudeService(bridge)?.list(userId, project.id) ?? []).filter(row => !listedIds.has(row.id) && ownedThreadIds.has(row.id) && (archived === locallyArchivedIds.has(row.id))));
        if (archived && locallyArchivedIds.size) {
          const localData = await readOwnedThreadSummariesFromJsonl(locallyArchivedIds)
            ?? await filterOwnedThreadList(bridge, [], locallyArchivedIds, "", true);
          const seen = new Set(data.map(item => threadIdFromListItem(item)));
          data = [...data, ...localData.filter(item => !seen.has(threadIdFromListItem(item)))];
        }
        return {
          ...result,
          hiddenThreadIds,
          data: sortThreadsForUser(store, userId, data, threadAccounts),
          nextCursor: null,
          backwardsCursor: null
        };
      } catch (error) {
        return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
      }
    }
  );

  app.post<{ Params: { id: string; threadId: string; action: string } }>("/api/projects/:id/threads/:threadId/:action", async (request, reply) => {
    const { id, threadId, action } = request.params;
    if (action !== "archive" && action !== "unarchive") return reply.code(404).send({ error: "Unknown action." });
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(id, userId);
    if (!project || !store.userCanAccessThread(threadId, userId, id)) return reply.code(404).send({ error: "Thread not found." });
    const locallyTracked = store.locallyArchivedThreadIds(userId, id).has(threadId);
    try {
      await bridge.request(action === "archive" ? "thread/archive" : "thread/unarchive", { threadId }, 30_000);
      store.setThreadLocallyArchived(threadId, userId, id, action === "archive");
      return { ok: true };
    } catch (error) {
      if (error instanceof Error
          && error.message.includes("Codex thread was not found in any configured account.")
          && (locallyTracked || await findThreadJsonlPathById(threadId))) {
        store.setThreadLocallyArchived(threadId, userId, id, action === "archive");
        return { ok: true, locallyArchived: true };
      }
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/presentation", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      const projectId = project.id;
      if (!store.userCanAccessThread(request.params.threadId, userId, projectId)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      const input = threadPresentationSchema.parse(request.body);
      const data = store.setThreadPinned(request.params.threadId, userId, input.pinned);
      if (!data) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/context", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project || !store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      const config = store.getThreadContextConfig(request.params.threadId, userId)
        ?? defaultThreadContextConfig(request.params.threadId);
      const [usage, pin] = await Promise.all([
        claudeService?.owns(request.params.threadId)
          ? claudeService.contextUsage.read(claudeService.storage.get(request.params.threadId)!)
          : readThreadContextUsage(request.params.threadId, config),
        Promise.resolve(store.getThreadContextPin(request.params.threadId, userId))
      ]);
      return {
        data: {
          ...usage,
          config,
          pin: pin ?? { threadId: request.params.threadId, text: "", updatedAt: null }
        }
      };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{Params:{id:string;threadId:string}}>("/api/projects/:id/threads/:threadId/tasks",async(request,reply)=>{
    try{
      reply.header('Cache-Control','private, no-store');
      const userId=userIdFromRequest(request,store),project=store.getProject(request.params.id,userId);
      if(!project)return reply.code(404).send({error:'Project not found.'});
      if(!store.userCanAccessThread(request.params.threadId,userId,project.id))return reply.code(403).send({error:'Thread is not visible for this logged-in user.'});
      return claudeService?.owns(request.params.threadId)?claudeService.tasks(userId,request.params.threadId):await backgroundTasks.read(userId,request.params.threadId);
    }catch(error){return reply.code(errorStatus(error)).send({error:error instanceof Error?error.message:String(error)});}
  });

  app.get<{ Params: { id: string; threadId: string }; Querystring: { view?: string; q?: string; cursor?: string; limit?: string } }>("/api/projects/:id/threads/:threadId/subagents", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const query = request.query ?? {};
      const view = query.view ?? "all";
      if (!(["all", "active", "history"].includes(view)) || (query.q !== undefined && query.q.length > 256)
        || (query.limit !== undefined && !/^\d+$/.test(query.limit)) || (query.cursor !== undefined && query.cursor.length > 1024)) {
        return reply.code(400).send({ error: "Invalid subagent directory query." });
      }
      const limit = query.limit === undefined ? 40 : Number(query.limit);
      if (limit < 1 || limit > 100) return reply.code(400).send({ error: "limit must be between 1 and 100." });
      if(claudeService?.owns(request.params.threadId)){const row=claudeService.storage.get(request.params.threadId)!;return await claudeSubagentDirectory(claudeService.storage,row,{...query,limit,activeRuntime:claudeService.summary(row).status.type==='active'});}
      try {
        return await readSubagentDirectoryPage(request.params.threadId, configuredSubagentRuntimeHomes(request.params.threadId), {
          view: view as "all" | "active" | "history", q: query.q, cursor: query.cursor, limit,
          inherited:store.getInheritedSubagents(request.params.threadId,userId),
          resolveSessionFile: (id, sessionsRoot) => findThreadJsonlPathById(id, sessionsRoot)
        });
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
      }
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string; threadId: string; agentThreadId: string }; Querystring: { before?: string; cursor?: string; fresh?: string; limit?: string } }>("/api/projects/:id/threads/:threadId/subagents/:agentThreadId", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const input = threadReadQuerySchema.parse(request.query ?? {});
      if(claudeService?.owns(request.params.threadId))return await claudeSubagentPage(claudeService.storage,claudeService.storage.get(request.params.threadId)!,request.params.agentThreadId,Number(input.cursor??input.before??0),input.limit);
      const record = findSubagentDescendant(request.params.threadId, request.params.agentThreadId, configuredSubagentRuntimeHomes(request.params.threadId))
        ?? store.getInheritedSubagents(request.params.threadId,userId).find(row=>row.id===request.params.agentThreadId);
      if (!record) return reply.code(404).send({ error: "Subagent thread not found." });
      const source = await resolveSubagentHistoryFile(record,findThreadJsonlPathById);
      if (!source) return reply.code(404).send({ error: "Subagent history file not found." });
      const {filePath,sessionsRoot}=source;
      const indexedPage = await readIndexedThreadPage(filePath, record.id, {
        sessionsRoot,
        before: input.before,
        cursor: input.cursor,
        limit: input.limit,
        backgroundRefresh: !record.inherited && !input.fresh && input.before === 0 && !input.cursor,
        maxEndOffset:record.maxEndOffset
      });
      const result = sanitizeThreadPayloadForClient({ thread: indexedPage.thread });
      if(record.inherited){const bounded=asRecord(asRecord(result).thread);bounded.preview='';bounded.inherited=true;}
      deferLargeToolOutputs(asRecord(result).thread);
      return { thread: asRecord(result).thread, history: indexedPage.history };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string; threadId: string; agentThreadId: string; itemId: string } }>("/api/projects/:id/threads/:threadId/subagents/:agentThreadId/items/:itemId/output", async (request, reply) => {
    try {
      reply.header("Cache-Control", "private, max-age=300");
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const record = findSubagentDescendant(request.params.threadId, request.params.agentThreadId, configuredSubagentRuntimeHomes(request.params.threadId))
        ?? store.getInheritedSubagents(request.params.threadId,userId).find(row=>row.id===request.params.agentThreadId);
      if (!record) return reply.code(404).send({ error: "Subagent thread not found." });
      const source = await resolveSubagentHistoryFile(record,findThreadJsonlPathById);
      const indexedItem = source ? await readIndexedThreadItem(source.filePath, record.id, request.params.itemId,{maxEndOffset:record.maxEndOffset}) : null;
      if (!indexedItem) return reply.code(404).send({ error: "Tool output was not found in the thread index." });
      const output = typeof indexedItem.aggregatedOutput === "string"
        ? indexedItem.aggregatedOutput
        : typeof indexedItem.output === "string" ? indexedItem.output : "";
      return { data: { output, bytes: Buffer.byteLength(output) } };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/context-config", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project || !store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      if(claudeService?.owns(request.params.threadId))return reply.code(409).send({error:'Claude 上下文窗口由原生模型决定，不应用 Codex 的窗口覆盖参数。'});
      const input = threadContextConfigSchema.parse(request.body ?? {});
      const resolved = threadContextFeatureEnabled
        ? resolveThreadContextConfig(request.params.threadId, input)
        : defaultThreadContextConfig(request.params.threadId);
      const data = store.setThreadContextConfig(request.params.threadId, userId, {
        profile: resolved.profile,
        contextWindow: resolved.contextWindow,
        compactTokenLimit: resolved.compactTokenLimit,
        scope: resolved.scope
      });
      if (!data) return reply.code(404).send({ error: "Thread not found." });
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/context-pin", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project || !store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      const input = threadContextPinSchema.parse(request.body ?? {});
      const data = store.setThreadContextPin(request.params.threadId, userId, input.text);
      if (!data) return reply.code(404).send({ error: "Thread not found." });
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/model-profile", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      const projectId = project.id;
      if (!store.userCanAccessThread(request.params.threadId, userId, projectId)) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      const input = threadModelProfileSchema.parse(request.body);
      input.model = effectiveRuntimeModel(bridge,userId,input.model);
      assertRuntimeModel(bridge, userIdFromRequest(request, store), input);
      assertRuntimeModel(bridge, userId, input, request.params.threadId);
      if (getClaudeService(bridge)?.owns(request.params.threadId)) await bridge.request("thread/resume", { threadId: request.params.threadId, model: input.model, excludeTurns: true });
      const supported = [...availableModelProfiles(), ...(getClaudeService(bridge)?.bindings.profiles(userId) ?? [])].some((profile) => profile.model === input.model && profile.effort === input.reasoningEffort);
      if (!supported) {
        return reply.code(400).send({ error: "Selected model profile is not available." });
      }
      const poolBridge = isAccountPoolBridge(bridge) ? bridge : null;
      if (poolBridge && !isReclaudeModel(input.model) && !poolBridge.canThreadUseModel(request.params.threadId, input.model)) {
        return reply.code(409).send({ error: "当前会话绑定的运行时尚不支持所选模型。请等待该账号空闲后自动更新模型目录，或从上一轮回答创建分支，选择支持此模型的账号；跨供应商也须通过分支切换。" });
      }
      const data = store.setThreadModelConfig(request.params.threadId, userId, input.model, input.reasoningEffort);
      if (!data) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      return { data };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // The speed tier belongs to the conversation, so every device sees the same one and other conversations are untouched.
  app.patch<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/service-tier", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(404).send({ error: "Thread not found." });
      const input = threadServiceTierSchema.parse(request.body);
      assertServiceTierEnabled(input.serviceTier);
      const data = store.setThreadServiceTier(request.params.threadId, userId, input.serviceTier);
      if (!data) return reply.code(404).send({ error: "Thread not found." });
      return { data: { serviceTier: data.serviceTier } };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put<{ Params: { id: string } }>("/api/projects/:id/threads/order", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      const input = threadOrderSchema.parse(request.body);
      const ownedThreadIds = store.ownedThreadIds(userId, project.id);
      if (input.threadIds.some((threadId) => !ownedThreadIds.has(threadId))) {
        return reply.code(404).send({ error: "Thread not found." });
      }
      store.setThreadOrder(userId, input.threadIds);
      const presentation = store.getThreadPresentation(userId, input.threadIds);
      return { data: input.threadIds.map((threadId) => presentation.get(threadId)).filter(Boolean) };
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId", async (request, reply) => {
    const userId = userIdFromRequest(request, store);
    const project = store.getProject(request.params.id, userId);
    if (!project) {
      return reply.code(404).send({ error: "Project not found." });
    }

    // Older tabs used the normal delete endpoint to "clean up" temporary
    // threads. Bound side chats can only be closed through their parent.
    const boundChild = store.sideChats.forThread(request.params.threadId);
    if (boundChild?.userId === userId && boundChild.projectId === project.id) return reply.code(409).send({ error: "请从所属主会话的侧边栏关闭此会话。" });
    const side = store.sideChats.get(request.params.threadId, userId, project.id);
    if (side && side.userId === userId && side.projectId === project.id) {
      try { await closeSideChat(bridge, store, side); }
      catch (error) { return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) }); }
    }
    const unusedThread = store.softDeleteThread(
      request.params.threadId,
      userId,
      project.id,
      false
    );
    if (!unusedThread) {
      return reply.code(404).send({ error: "Thread not found." });
    }
    return { ok: true, data: unusedThread };
  });

  app.get<{Params:{id:string;threadId:string};Querystring:{download?:string}}>("/api/projects/:id/threads/:threadId/tool-output-archive",async(request,reply)=>{
    try{
      const userId=userIdFromRequest(request,store);
      if(!store.userCanAccessThread(request.params.threadId,userId,request.params.id))return reply.code(403).send({error:"Thread is not visible for this logged-in user."});
      const root=toolArchiveRoot(serverConfig.dataDir,userId);
      const id=z.string().uuid().parse(request.params.threadId),claude=getClaudeService(bridge);
      const nativeArchive=claude?.owns(id)?claude.toolArchive(userId,id):null;
      const summary=nativeArchive?.summary??await readToolArchiveSummary(root,id);
      reply.header("Cache-Control","private, no-store");
      if(request.query.download==="1"){
        if(!summary)return reply.code(404).send({error:"工具结果附件不存在。"});
        return reply.type("application/gzip").header("X-Content-Type-Options","nosniff").header("Content-Disposition",`attachment; filename="tool-results-${request.params.threadId}.jsonl.gz"`).header("Content-Length",String(summary.archiveBytes)).send(fs.createReadStream(nativeArchive?.path??toolArchivePath(root,request.params.threadId)));
      }
      return {data:summary};
    }catch(error){return reply.code(errorStatus(error)).send({error:error instanceof Error?error.message:String(error)});}
  });

  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/migrate-runtime", async (request, reply) => {
    try {
      const userId=userIdFromRequest(request,store);
      if(!store.userCanAccessThread(request.params.threadId,userId,request.params.id))return reply.code(403).send({error:"无权迁移此会话。"});
      if(!historyTransfers||!claudeService)return reply.code(409).send({error:"ReClaude 尚未配置。"});
      const input=z.object({operationId:z.string().uuid(),model:z.string().min(1).max(120)}).strict().parse(request.body);
      if(![...availableModelProfiles(),...claudeService.profiles(userId)].some(profile=>profile.model===input.model))return reply.code(400).send({error:"目标模型不可用。"});
      const result=await historyTransfers.migrate({operationId:input.operationId,sourceThreadId:request.params.threadId,userId,
        projectId:request.params.id,targetModel:input.model,targetAccountId:allowedAccountForUser(userId)??undefined});
      return {data:result};
    } catch(error) {
      const code=error instanceof Error&&"code"in error?String(error.code):"migration_failed";
      const quota=claudeService?.storage.quota();
      if(code==="claude_session_rate_limit"&&quota)reply.header("Retry-After",String(quota.retryAfterSeconds));
      return reply.code(errorStatus(error)).send({error:error instanceof Error?error.message:String(error),code,
        ...(code==="claude_session_rate_limit"&&quota?{retryAfterSeconds:quota.retryAfterSeconds,retryAt:quota.retryAt}:{})});
    }
  });
  app.get<{Params:{id:string;threadId:string;operationId:string}}>("/api/projects/:id/threads/:threadId/migration-source/:operationId",async(request,reply)=>{
    const userId=userIdFromRequest(request,store);
    if(!store.userCanAccessThread(request.params.threadId,userId,request.params.id))return reply.code(403).send({error:"无权读取此历史。"});
    const file=historyTransfers?.archive(request.params.operationId,userId,request.params.threadId);
    if(!file)return reply.code(404).send({error:"迁移源记录不存在。"});
    return reply.header("Cache-Control","private, no-store").header("X-Content-Type-Options","nosniff")
      .header("Content-Disposition",'attachment; filename="migration-source.jsonl"').type("application/x-ndjson").send(fs.createReadStream(file));
  });

  app.get<{Params:{id:string;threadId:string;operationId:string}}>("/api/projects/:id/threads/:threadId/branch-status/:operationId",async(request,reply)=>{
    const userId=userIdFromRequest(request,store),{id,threadId,operationId}=request.params;
    reply.header('Cache-Control','private, no-store');
    if(!store.userCanAccessThread(threadId,userId,id))return reply.code(403).send({error:'无权查看此分支任务。'});
    if(!/^[a-f0-9-]{36}$/i.test(operationId))return reply.code(400).send({error:'分支任务标识无效。'});
    const progress=historyTransfers?.status(operationId,userId,id,threadId);
    if(!progress)return reply.code(404).send({error:'分支任务不存在。'});
    let result:unknown;
    if(progress.phase==='completed'&&progress.targetThreadId){
      const response=asRecord(await bridge.request('thread/read',{threadId:progress.targetThreadId,includeTurns:false}));
      result={data:{thread:{...asRecord(response.thread),configuredModel:progress.model,configuredReasoningEffort:progress.reasoningEffort??'medium'},
        turn:null,sourceThreadId:threadId,sourceTurnId:progress.sourceTurnId,branchMode:'cross-runtime'}};
    }
    return {data:{...progress,...(result?{result}:{})}};
  });

  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/branch", async (request, reply) => {
    let releaseBranch: (() => void) | undefined;
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const input = threadBranchSchema.parse(request.body ?? {});
      const targetProject = input.targetProjectId ? store.getProject(input.targetProjectId, userId) : project;
      if (!targetProject) return reply.code(404).send({ error: "Target project not found." });
      const claude = getClaudeService(bridge);
      const sourceIsClaude = Boolean(claude?.owns(request.params.threadId));
      if (input.model && sourceIsClaude !== isReclaudeModel(input.model)) {
        if (!historyTransfers || !claude) throw new Error("跨运行时分支尚未配置。");
        if (targetProject.id !== project.id || input.prompt || input.archiveToolOutputs) throw new Error("跨运行时分支不接受修改目录、附加消息或精简历史。");
        if (!input.operationId) throw new Error("跨运行时分支需要唯一操作标识。");
        assertRuntimeModel(bridge, userId, {model: input.model});
        if(input.reasoningEffort&&![...availableModelProfiles(),...claude.profiles(userId)].some(p=>p.model===input.model&&p.effort===input.reasoningEffort))return reply.code(400).send({error:"所选模型不支持该推理级别。"});
        const restriction = allowedAccountForUser(userId);
        if (restriction && input.targetAccountId && restriction !== input.targetAccountId) throw new Error("无权使用所选目标账号。");
        const targetAccountId = restriction ?? input.targetAccountId;
        if (isReclaudeModel(input.model) && input.targetAccountId) throw new Error("ReClaude 账号由目标模型绑定确定。");
        if (targetAccountId && (!input.model.startsWith("gpt-") || !isAccountPoolBridge(bridge) || !bridge.hasAccount(targetAccountId))) throw new Error("所选 GPT 账号不存在或不支持该模型。");
        const transferInput={operationId:input.operationId,sourceThreadId:request.params.threadId,userId,
          projectId:project.id,targetModel:input.model,targetAccountId,sourceTurnId:input.turnId,targetReasoningEffort:input.reasoningEffort};
        if(input.background){
          await historyTransfers.startBackground(transferInput);
          return reply.code(202).send({data:{branchPending:true,operationId:input.operationId}});
        }
        const transfer = asRecord(await historyTransfers.migrate(transferInput));
        const result=asRecord(await bridge.request("thread/read",{threadId:transfer.threadId,includeTurns:false}));
        return {data:{thread:{...asRecord(result.thread),configuredModel:input.model,configuredReasoningEffort:input.reasoningEffort??"medium"},turn:null,sourceThreadId:request.params.threadId,sourceTurnId:input.turnId,
          branchMode:"cross-runtime",warnings:transfer.warnings,historySourceUrl:transfer.historySourceUrl}};
      }
      if (claude?.owns(request.params.threadId)) {
        if (input.targetAccountId) throw new Error("ReClaude 分支的账号由目标模型绑定确定。");
        if (input.prompt) throw new Error("离线 fork 不接受模型消息；请创建分支后再发送任务。");
        if (input.archiveToolOutputs) throw new Error("Claude 分支保留完整原生历史，不支持精简工具历史。");
        const source = claude.storage.get(request.params.threadId)!;
        const model = effectiveRuntimeModel(bridge,userId,input.model ?? source.model);
        assertRuntimeModel(bridge, userId, { model });
        const effort=claude.bindings.effort(userId,model,input.reasoningEffort??store.getThreadOwner(source.id)?.reasoningEffortOverride);
        const result = asRecord(await bridge.request("thread/fork", { threadId: source.id, model, effort, projectId: targetProject.id, lastTurnId: input.turnId }));
        const thread = asRecord(result.thread);
        store.updateThreadDisplayName(String(thread.id), userId, String(thread.name));
        return { data: { thread, turn: null, sourceThreadId: source.id, sourceTurnId: input.turnId,
          targetAccount: { id: model.split("@")[1], label: "ReClaude" }, branchMode: "claude-offline" } };
      }
      if (isReclaudeModel(input.model)) throw new Error("Codex 原生会话不能作为 Claude 会话续接，请新建 Claude 会话。");
      const sourceExecution = targetProject.id === project.id ? store.getThreadExecutionSettings(request.params.threadId, userId) : null;
      const branchExecution = sourceExecution ?? { sandbox: targetProject.defaultSandbox, approvalPolicy: targetProject.defaultApprovalPolicy };
      releaseBranch = branchGate.enter();
      // Resolve the source account and metadata cheaply first. Native forks do
      // not need to hydrate a potentially hundreds-of-megabytes history in
      // Node; Codex performs the exact fork inside the owning app-server.
      const poolBridge = isAccountPoolBridge(bridge) ? bridge : null;
      const persistedSourcePath = await findThreadJsonlPathById(request.params.threadId);
      const inheritedCandidates=new Map(store.getInheritedSubagents(request.params.threadId,userId).map(row=>[row.id,row]));
      for(const row of subagentsForInheritance(request.params.threadId,configuredSubagentRuntimeHomes(request.params.threadId)))inheritedCandidates.set(row.id,row);
      const inheritedSubagents=inheritedCandidates.size && persistedSourcePath
        ? await freezeInheritedSubagents([...inheritedCandidates.values()],request.params.threadId,
          await indexedBranchCutoffTime(persistedSourcePath,request.params.threadId,input.turnId),
          row=>findThreadJsonlPathById(row.id,path.join(row.runtimeHome,'sessions'))) : [];
      let sourceThread: Record<string, unknown>;
      try {
        const source = await bridge.request("thread/read", { threadId: request.params.threadId, includeTurns: false }, 60_000);
        sourceThread = asRecord(asRecord(source).thread);
      } catch (error) {
        // A retired/disabled account cannot answer thread/read, but its exact
        // immutable JSONL remains a valid native-fork source for an active account.
        if (!poolBridge || !persistedSourcePath) throw error;
        sourceThread = asRecord(await readThreadSummaryFromJsonl(persistedSourcePath, request.params.threadId));
        sourceThread.path = persistedSourcePath;
      }
      const storedPin = store.getThreadContextPin(request.params.threadId, userId)?.text ?? "";
      const manualPin = isLegacyGeneratedBranchPin(storedPin) ? "" : storedPin;
      const owner = store.getThreadOwner(request.params.threadId);
      const sourceContextConfig = store.getThreadContextConfig(request.params.threadId, userId)
        ?? defaultThreadContextConfig(request.params.threadId);
      const sourceContextUsage = await readThreadContextUsage(request.params.threadId, sourceContextConfig);
      const presentation = store.getThreadPresentation(userId, [request.params.threadId]).get(request.params.threadId);
      const model = input.model ?? presentation?.model ?? owner?.modelOverride ?? project.defaultModel;
      if (input.model && !availableModelProfiles().some(profile => profile.model === input.model)) {
        return reply.code(400).send({ error: "Selected branch model is not available." });
      }
      const reasoningEffort = input.reasoningEffort ?? presentation?.reasoningEffort ?? owner?.reasoningEffortOverride ?? project.defaultReasoningEffort;
      if(input.reasoningEffort&&!availableModelProfiles().some(p=>p.model===model&&p.effort===input.reasoningEffort))return reply.code(400).send({error:"所选模型不支持该推理级别。"});
      const contextConfig = threadContextConfigOverrides(
        sourceContextConfig,
        contextWindowMeasuredForConfig(sourceContextConfig, sourceContextUsage)
      );
      const allowedAccountId = allowedAccountForUser(userId);
      if (allowedAccountId && input.targetAccountId && allowedAccountId !== input.targetAccountId) throw new Error("无权使用所选目标账号。");
      const forcedTargetAccountId=allowedAccountId ?? input.targetAccountId;
      if (input.targetAccountId && (!model.startsWith("gpt-") || !poolBridge?.hasAccount(input.targetAccountId))) throw new Error("所选 GPT 账号或模型不可用。");
      if (allowedAccountId && (!poolBridge || !poolBridge.hasAccount(allowedAccountId))) {
        throw new Error(`${userId} 的专用账号 ${allowedAccountId} 当前不可用。`);
      }
      let routing = poolBridge?.getBranchRoutingDecision(request.params.threadId, model, forcedTargetAccountId ?? undefined) ?? null;
      const nativeFork = !routing || routing.mode === "native";
      const browserMcp = options.browserTools ? mintBrowserMcpConfig(userId, targetProject.id) : null;
      const forkParams = {
        threadId: request.params.threadId,
        lastTurnId: input.turnId,
        cwd: targetProject.rootPath,
        model,
        approvalPolicy: branchExecution.approvalPolicy,
        sandbox: branchExecution.sandbox,
        threadSource: "user",
        config: { ...contextConfig, ...browserMcp?.config, model_reasoning_effort:reasoningEffort },
        excludeTurns: true,
        deferGoalContinuation: true
      };

      // Cross-account branches are still native Codex forks. The source JSONL
      // is exposed to the selected target through a private immutable snapshot;
      // no summary or reconstructed prompt is substituted for model history.
      let snapshot: Awaited<ReturnType<typeof createCrossAccountForkSnapshot>> | null = null;
      let started: unknown;
      let streamedBranch = false;
      let toolArchive:ToolArchiveSummary|undefined;
      try {
        const sourcePath = persistedSourcePath ?? stringOrNull(sourceThread.path) ?? stringOrNull(sourceThread.rolloutPath);
        const sourceSessionsRoot = sourcePath ? threadJsonlSessionsRoot(sourcePath) : null;
        const sourceSize = sourcePath ? (await rolloutLogicalStat(sourcePath)).size : 0;
        const legacySource=(sourceSize>=largeThreadForkBytes||input.archiveToolOutputs)&&sourcePath?await isLegacyRollout(sourcePath):false;
        if(input.archiveToolOutputs&&(!poolBridge||!routing||!sourcePath||!sourceSessionsRoot||!legacySource))throw new BranchConflictError("此历史格式暂不支持安全归档工具结果；原会话未修改。");
        // User-authorized pool-wide policy: large compatible histories are
        // archived before loading, not only after an out-of-memory rejection.
        // Never mutate the source or rewrite an unsupported history format.
        const archiveToolOutputs = input.archiveToolOutputs || (sourceSize >= largeThreadForkBytes && legacySource);
        if (poolBridge && routing && sourcePath && sourceSessionsRoot && (sourceSize >= largeThreadForkBytes||input.archiveToolOutputs) && legacySource) {
          // Archiving is bounded to one <=64MiB record at a time, but still
          // requires host headroom before parsing/compressing any result.
          if(archiveToolOutputs)assertLargeBranchMemory(64*1024*1024);
          else assertLargeBranchMemory(sourceSize);
          const accountHeadroom = poolBridge.getAccountMemoryHeadroom(routing.targetAccount.id);
          if (!archiveToolOutputs&&accountHeadroom !== null) assertLargeBranchMemory(sourceSize, accountHeadroom);
          const copied = await copyLargeThreadBranch({
            sourcePath, sourceSessionsRoot, sourceThreadId: request.params.threadId,
            lastTurnId: input.turnId, targetSessionsRoot: path.join(routing.targetAccount.codexHome, "sessions"),
            compactToolOutputs:input.compactToolOutputs,
            cwd: targetProject.rootPath,
            ...(archiveToolOutputs?{toolArchiveRoot:toolArchiveRoot(serverConfig.dataDir,userId)}:{})
          });
          if(archiveToolOutputs){
            try{
              assertLargeBranchMemory(copied.copiedBytes);
              if (model.startsWith("gpt-")) {
                const next = poolBridge.getBranchRoutingDecision(request.params.threadId, model, forcedTargetAccountId ?? undefined, largeBranchMemoryBudget(copied.copiedBytes));
                if (next.targetAccount.id !== routing.targetAccount.id) {
                  await relocateLargeThreadBranch(copied, path.join(routing.targetAccount.codexHome, "sessions"), path.join(next.targetAccount.codexHome, "sessions"));
                  console.info("branch.memory_reroute", { sourceThreadId: request.params.threadId, threadId: copied.threadId,
                    fromAccountId: routing.targetAccount.id, targetAccountId: next.targetAccount.id, copiedBytes: copied.copiedBytes });
                }
                routing = next;
              }
              const headroom=poolBridge.getAccountMemoryHeadroom(routing.targetAccount.id);if(headroom!==null)assertLargeBranchMemory(copied.copiedBytes,headroom);
            }
            catch(error){await fs.promises.unlink(copied.path);const archivePath=toolArchivePath(toolArchiveRoot(serverConfig.dataDir,userId),copied.threadId);await Promise.all([archivePath,`${archivePath}.json`].map(f=>fs.promises.unlink(f).catch(()=>{})));throw error;}
            toolArchive=copied.toolArchive;
          }
          // Register the durable copy before native loading. Even a transport
          // failure must not leave an inaccessible anonymous history file.
          poolBridge.assignThreadsToAccount([copied.threadId], routing.targetAccount.id);
          store.registerThreadOwner({ threadId: copied.threadId, userId, projectId: targetProject.id,
            rootPath: targetProject.rootPath, model, reasoningEffort });
          store.setInheritedSubagents(copied.threadId,userId,inheritedSubagents);
          store.updateThreadDisplayName(copied.threadId, userId, branchTitle(
            presentation?.displayName ?? stringOrNull(sourceThread.name) ?? "会话",
            routing.targetAccount.label, routing.sourceAccount?.label ?? null
          ));
          started = await bridge.request("thread/resume", {
            threadId: copied.threadId, path: copied.path, cwd: targetProject.rootPath, model,
            approvalPolicy: branchExecution.approvalPolicy, sandbox: branchExecution.sandbox,
            config: { ...contextConfig, ...browserMcp?.config }, excludeTurns: true
          }, 60_000);
          streamedBranch = true;
          console.info("branch.legacy_stream_import", { sourceThreadId: request.params.threadId,
            threadId: copied.threadId, copiedBytes: copied.copiedBytes, targetAccountId: routing.targetAccount.id });
        } else if (!poolBridge || !routing) {
          started = await bridge.request("thread/fork", forkParams, 60_000);
        } else if (nativeFork) {
          started = await poolBridge.forkThreadOnAccount(routing.targetAccount.id, forkParams, 60_000);
        } else {
          const sourcePath = persistedSourcePath ?? stringOrNull(sourceThread.path) ?? stringOrNull(sourceThread.rolloutPath);
          const sourceSessionsRoot = sourcePath
            ? routing.sourceAccount
              ? threadJsonlSessionsRoot(sourcePath)
              : threadJsonlSessionsRoot(sourcePath)
            : null;
          if (!sourcePath || !sourceSessionsRoot) {
            throw new Error("Codex did not expose the source session path for an exact cross-account branch.");
          }
          snapshot = await createCrossAccountForkSnapshot(
            sourcePath,
            sourceSessionsRoot
          );
          started = await poolBridge.forkThreadOnAccount(routing.targetAccount.id, {
            ...forkParams,
            path: snapshot.path
          }, 60_000);
        }
      } finally {
        await snapshot?.remove();
      }
      const createdThread = asRecord(asRecord(started).thread);
      const createdThreadId = stringOrNull(createdThread.id);
      if (!createdThreadId) throw new Error("Codex did not return a branch thread id.");

      store.registerThreadOwner({
        threadId: createdThreadId,
        userId,
        projectId: targetProject.id,
        rootPath: targetProject.rootPath,
        model,
        reasoningEffort
      });
      store.setThreadExecutionSettings(createdThreadId, userId, branchExecution.sandbox, branchExecution.approvalPolicy);
      store.setInheritedSubagents(createdThreadId,userId,inheritedSubagents);
      if (browserMcp?.bindingId) bindBrowserMcpThread(browserMcp.bindingId, createdThreadId, store);
      const targetAccount = poolBridge?.getKnownThreadAccount(createdThreadId)
        ?? (routing ? { id: routing.targetAccount.id, label: routing.targetAccount.label } : null);
      const name = branchTitle(
        `${presentation?.displayName ?? stringOrNull(sourceThread.name) ?? stringOrNull(sourceThread.preview) ?? "会话"}${toolArchive?"（精简工具）":""}`,
        targetAccount?.label ?? null,
        routing?.sourceAccount?.label ?? null
      );
      store.updateThreadDisplayName(createdThreadId, userId, name);
      // Only user-authored pins remain durable; legacy generated handoff pins
      // are intentionally not inherited by new native branches.
      if (manualPin) store.setThreadContextPin(createdThreadId, userId, manualPin);
      store.setThreadContextConfig(createdThreadId, userId, {
        profile: sourceContextConfig.profile,
        contextWindow: sourceContextConfig.contextWindow,
        compactTokenLimit: sourceContextConfig.compactTokenLimit,
        scope: sourceContextConfig.scope
      });
      createdThread.name = name;
      createdThread.title = name;
      void bridge.request("thread/name/set", { threadId: createdThreadId, name }).catch((error) => {
        console.warn("Native Codex branch title failed", error);
      });

      const turn = input.prompt ? await bridge.request("turn/start", {
        threadId: createdThreadId,
        // Only a prompt explicitly supplied by the caller starts a new turn.
        input: [{ type: "text", text: input.prompt, text_elements: [] }],
        cwd: targetProject.rootPath,
        approvalPolicy: targetProject.defaultApprovalPolicy,
        sandboxPolicy: targetProject.defaultSandbox === "danger-full-access"
          ? { type: "dangerFullAccess" }
          : targetProject.defaultSandbox === "read-only"
            ? { type: "readOnly", networkAccess: false }
            : { type: "workspaceWrite", writableRoots: [targetProject.rootPath], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        model,
        effort: reasoningEffort,
        config: threadTurnContextConfigOverrides(
          sourceContextConfig,
          contextWindowMeasuredForConfig(sourceContextConfig, sourceContextUsage)
        )
      }, 60_000) : null;
      store.touchThreadOwner(createdThreadId);
      return {
        data: {
          thread: {...createdThread,configuredModel:model,configuredReasoningEffort:reasoningEffort},
          turn,
          sourceThreadId: request.params.threadId,
          sourceTurnId: input.turnId,
          targetAccount,
          ...(toolArchive?{toolArchive}:{}),
          branchMode: toolArchive ? "legacy-tool-archive" : streamedBranch ? "legacy-stream-import" : nativeFork ? "native" : "cross-account-native"
        }
      };
    } catch (error) {
      console.warn("Native Codex branch request failed", {
        threadId: request.params.threadId,
        error: error instanceof Error ? error.message : String(error)
      });
      return reply.code(errorStatus(error) === 500 ? 502 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      releaseBranch?.();
    }
  });

  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/review", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const input = z.object({ branch: z.string().trim().min(1).max(120).optional() }).strict().parse(request.body ?? {});
      const target = input.branch
        ? { type: "baseBranch", branch: input.branch }
        : { type: "uncommittedChanges" };
      await assertTrackedUserQuotaAvailable(bridge, store, userId, request.params.threadId);
      await bridge.request("thread/resume", {
        threadId: request.params.threadId,
        config: browserMcpForThread(request.params.threadId),
        cwd: project.rootPath,
        approvalPolicy: project.defaultApprovalPolicy,
        sandbox: project.defaultSandbox
      }, 30_000);
      const result = await bridge.request("review/start", {
        threadId: request.params.threadId,
        target,
        delivery: "inline"
      }, 60_000);
      store.touchThreadOwner(request.params.threadId);
      return { data: result };
    } catch (error) {
      return reply.code(errorStatus(error) === 500 ? 502 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/edit-latest", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const { turnId, expectedLatestTurnId, allowHistoryRewrite } = z.object({
        turnId: z.string().min(1), expectedLatestTurnId: z.string().min(1).optional(), allowHistoryRewrite: z.boolean().default(false)
      }).strict().parse(request.body ?? {});
      if (allowHistoryRewrite && !expectedLatestTurnId) return reply.code(400).send({ error: "编辑历史提问必须校验当前末轮，原记录未改动。" });
      const summary = await bridge.request("thread/read", { threadId: request.params.threadId, includeTurns: false }, 30_000);
      const historyMode = asRecord(asRecord(summary).thread).historyMode;
      const goalState = await bridge.request("thread/goal/get", { threadId: request.params.threadId }, 30_000) as { goal?: { status?: string } | null };
      if (goalState?.goal?.status === "active") {
        return reply.code(409).send({ error: "当前 Goal 仍在自动续跑；请先暂停或结束 Goal，再编辑最后一条提问。" });
      }
      const queued = await bridge.request("thread/queue/list", { threadId: request.params.threadId, limit: 1 }, 30_000) as { data?: unknown[] };
      if (queued?.data?.length) {
        return reply.code(409).send({ error: "当前会话还有排队消息；请先处理排队消息，再编辑最后一条提问。" });
      }
      if (historyMode === "legacy" && isAccountPoolBridge(bridge)) {
        // The guarded compatibility path stops only an idle owning runtime,
        // appends the Codex replay marker, and verifies/reverses it on failure.
        // Do not call paginated turns/list or revert for a legacy rollout.
        const result = await bridge.rollbackLegacyLatest(request.params.threadId, turnId,
          expectedLatestTurnId ? { expectedLatestTurnId, allowHistoryRewrite } : undefined);
        store.touchThreadOwner(request.params.threadId);
        // History reads update their incremental index from the appended marker.
        // An edit acknowledgement must not scan/render the full history or turn
        // a successfully committed rollback into a timeout and a second rollback.
        return { data: result };
      }
      if (historyMode !== "paginated") {
        return reply.code(409).send({ error: "当前运行时不支持安全撤回此会话；草稿和附件仍保留。" });
      }
      const mutate = async (runtime: CodexBridge) => {
      // Recheck goal/queue under the request barrier; a second browser must
      // never sneak a new turn between latest-turn validation and the revert.
      const goal = asRecord(await runtime.request("thread/goal/get", { threadId: request.params.threadId }, 30_000));
      const queue = asRecord(await runtime.request("thread/queue/list", { threadId: request.params.threadId, limit: 1 }, 30_000));
      if (!("goal" in goal) || asRecord(goal.goal).status === "active" || !Array.isArray(queue.data) || queue.data.length || queue.nextCursor) throw new LegacyRollbackConflictError("会话有持续目标或排队消息，请先暂停处理；草稿仍保留。");
      const latest = await runtime.request("thread/turns/list", {
        threadId: request.params.threadId,
        limit: 1,
        itemsView: "notLoaded",
        sortDirection: "desc"
      }, 30_000) as { data?: Array<{ id?: string; status?: string }> };
      const lastTurn = latest.data?.[0];
      if (!lastTurn || lastTurn.id !== (expectedLatestTurnId ?? turnId) || (!allowHistoryRewrite && lastTurn.id !== turnId)) {
        throw new LegacyRollbackConflictError("会话已更新，请刷新后重试；原记录未改动。");
      }
      if (lastTurn.status !== "completed" && lastTurn.status !== "failed" && lastTurn.status !== "interrupted") {
        throw new LegacyRollbackConflictError("这轮仍在运行，请等待完成后再撤回。");
      }
      // Paginated revert operates on a loaded thread. This does not undo
      // filesystem changes made during that turn.
      await runtime.request("thread/resume", {
        threadId: request.params.threadId,
        excludeTurns: true,
        config: browserMcpForThread(request.params.threadId),
        cwd: project.rootPath,
        approvalPolicy: project.defaultApprovalPolicy,
        sandbox: project.defaultSandbox
      }, 30_000);
      // Native paginated revert deletes its suffix. Preserve a recoverable,
      // owner-scoped native snapshot first (no full-history response in Node).
      // This is an archived safety copy, not the conversation the user sends to.
      const backup = asRecord(asRecord(await runtime.request("thread/fork", {
        threadId: request.params.threadId, lastTurnId: lastTurn.id, excludeTurns: true
      }, 60_000)).thread);
      const backupId = typeof backup.id === "string" ? backup.id : "";
      if (!backupId || backupId === request.params.threadId) throw new Error("未能保存编辑前备份，原问答未撤回。");
      if (isAccountPoolBridge(bridge)) {
        const account = bridge.getKnownThreadAccount(request.params.threadId);
        if (!account) throw new Error("无法确认编辑备份的所属账号，原问答未撤回。");
        bridge.assignThreadsToAccount([backupId], account.id);
      }
      store.registerThreadOwner({ threadId: backupId, userId, projectId: project.id, rootPath: project.rootPath });
      const original = asRecord(asRecord(summary).thread);
      const presentation = store.getThreadPresentation(userId, [request.params.threadId]).get(request.params.threadId);
      const name = `编辑前备份 · ${presentation?.displayName ?? original.name ?? original.preview ?? "会话"} · ${new Date().toISOString()}`;
      store.updateThreadDisplayName(backupId, userId, name);
      store.setThreadLocallyArchived(backupId, userId, project.id, true);
      await runtime.request("thread/name/set", { threadId: backupId, name }, 30_000);
      await runtime.request("thread/archive", { threadId: backupId }, 30_000);
      const reverted = asRecord(await runtime.request("thread/revert", { threadId: request.params.threadId, beforeTurnId: turnId }, 60_000));
      return { ...reverted, recoveryThreadId: backupId };
      };
      const result = isAccountPoolBridge(bridge) ? await bridge.withThreadMaintenance(request.params.threadId, mutate) : await mutate(bridge);
      store.touchThreadOwner(request.params.threadId);
      return { data: result };
    } catch (error) {
      if (error instanceof Error && error.message.includes("thread/revert only supports paginated threads")) {
        return reply.code(409).send({
          code: "LEGACY_ROLLBACK_UNAVAILABLE",
          error: "这条会话使用 Codex 默认的 legacy 历史格式；当前运行的 Codex 版本没有可安全撤回此格式最后一轮的接口。原记录未改动。"
        });
      }
      return reply.code(errorStatus(error) === 500 ? 502 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Complete native bytes, streamed after the same ownership checks as export.
  // No JSON parsing, no tool truncation and no intermediate full-history string.
  app.get<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/history-source", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project.id)) return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      const source = await findThreadJsonlPathById(request.params.threadId);
      if (!source) return reply.code(404).send({ error: "历史尚未持久化，请稍后重试。" });
      const size = (await rolloutLogicalStat(source)).size;
      reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
      reply.type("application/x-ndjson").header("Content-Disposition", `attachment; filename="history-${request.params.threadId.replace(/[^a-zA-Z0-9-]/g, "_")}.jsonl"`);
      reply.header("Content-Length", String(size));
      if (!size) return reply.send("");
      return reply.send(await rolloutReadStream(source, { start: 0, end: size - 1 }, 0));
    } catch (error) { return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) }); }
  });

  app.post<{ Params: { id: string; threadId: string } }>("/api/projects/:id/threads/:threadId/export", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = store.getProject(request.params.id, userId);
      if (!project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      if (!store.userCanAccessThread(
        request.params.threadId,
        userId,
        project.id
      )) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }

      const input = threadExportSchema.parse(request.body ?? {});
      const fallbackPath = await findThreadJsonlPathById(request.params.threadId);
      if (!fallbackPath) return reply.code(409).send({ error: "历史尚未持久化，请稍后导出；不会请求运行时加载完整会话。" });
      if ((await rolloutLogicalStat(fallbackPath)).size > MAX_FULL_HISTORY_BYTES) {
        const nativeHistoryUrl = `/api/projects/${encodeURIComponent(project.id)}/threads/${encodeURIComponent(request.params.threadId)}/history-source`;
        return reply.code(413).send({ code: "HISTORY_MEMORY_LIMIT", nativeHistoryUrl,
          error: `此会话过大，已安全停止 Markdown/JSON 全量渲染。完整原始记录可流式下载：${nativeHistoryUrl}；原文未修改。` });
      }
      let result: unknown = await readThreadFromJsonl(fallbackPath, request.params.threadId);
      result = sanitizeThreadPayloadForClient(result);

      const thread = asRecord(asRecord(result).thread);
      const settings = store.getLocalSendSettings(userId);
      const outputRoot = validateServerOutputPath(input.outputPath, settings);
      const outputDir = path.join(outputRoot, safeFolderSegment(userId, "user"));
      fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });

      const filename = exportFileName(thread, request.params.threadId, input.format);
      const filePath = path.join(outputDir, filename);
      const rendered = renderThreadExport(thread, { name: project.name, rootPath: project.rootPath }, request.params.threadId, input.format);
      fs.writeFileSync(filePath, rendered.content, { mode: 0o600 });
      const stat = fs.statSync(filePath);
      const target = resolveProjectFilePath(project.rootPath, filePath, {
        allowOutsideRoot: serverConfig.allowOutsideProjectRoot
      });
      const sentLocal = input.sendLocal
        ? await sendFileToLocalViaSsh(settingsForCurrentAccessDevice(settings, request, userId), target.filePath, input.destinationPath)
        : undefined;

      return {
        data: {
          name: path.basename(target.filePath),
          path: target.filePath,
          relativePath: target.relativePath,
          size: stat.size,
          mime: rendered.mime,
          rawUrl: rawFileUrl(project.id, target.relativePath),
          format: input.format,
          outputPath: outputDir,
          sentLocal: sentLocal
            ? {
                sourcePath: target.filePath,
                relativePath: target.relativePath,
                name: path.basename(target.filePath),
                size: stat.size,
                ...sentLocal
              }
            : undefined
        }
      };
    } catch (error) {
      return reply.code(errorStatus(error) === 500 ? 502 : errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { threadId: string }; Querystring: { projectId?: string; before?: string; cursor?: string; fresh?: string; limit?: string } }>("/api/threads/:threadId", async (request, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const userId = userIdFromRequest(request, store);
      const input = threadReadQuerySchema.parse(request.query ?? {});
      const project = input.projectId ? store.getProject(input.projectId, userId) : null;
      if (input.projectId && !project) {
        return reply.code(404).send({ error: "Project not found." });
      }
      if (!store.userCanAccessThread(
        request.params.threadId,
        userId,
        project?.id
      )) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }

      const claude = getClaudeService(bridge);
      if (claude?.owns(request.params.threadId)) {
        const page=await claude.readHistory(request.params.threadId,input.before,input.limit,input.cursor);
        deferLargeToolOutputs(page.thread);
        return {...page,thread:withThreadAccount({...page.thread,
          answeredQuestionItemIds:store.answeredQuestionItemIds(request.params.threadId,userId),
          questionAnswers:questionAnswersForPage(store,request.params.threadId,userId,page.thread)},request.params.threadId,threadAccounts)};
      }

      const presentation = store.getThreadPresentation(userId, [request.params.threadId]).get(request.params.threadId);
      const modelPresentation = resolvedThreadModelPresentation(store, userId, request.params.threadId, presentation);

      let result: unknown;
      // Persisted JSONL is local, paginated and independent of the shared Codex
      // app-server queue. Prefer it for every existing session, not only huge ones.
      const fallbackPath = await findThreadJsonlPathById(request.params.threadId);
      if (fallbackPath) {
        const transfer=claude?displayTransfer(claude.storage,request.params.threadId,userId):null;
        const display=transfer?await readMigrationDisplay(claude!.storage,transfer,await readThreadSummaryFromJsonl(fallbackPath,request.params.threadId),input.before,input.limit,fallbackPath,undefined,undefined,input.cursor):null;
        const indexedPage = display??await readBranchHistoryPage(fallbackPath, request.params.threadId, {
          before: input.before,
          cursor: input.cursor,
          limit: input.limit,
          backgroundRefresh: !input.fresh && input.before === 0 && !input.cursor
        }, parentId => store.getThreadOwner(parentId)?.userId === userId);
        result = { thread: overlayJournal(indexedPage.thread as Record<string, unknown>, (turnId) => store.readTimelineItems(request.params.threadId, turnId), input.before === 0 && !input.cursor) };
        result = sanitizeThreadPayloadForClient(result);
        const clientThread = asRecord(result).thread;
        deferLargeToolOutputs(clientThread);
        return {
          thread: withThreadAccount({ ...asRecord(applyThreadPresentation(clientThread, presentation, modelPresentation)),
            answeredQuestionItemIds: store.answeredQuestionItemIds(request.params.threadId, userId),
            questionAnswers: questionAnswersForPage(store, request.params.threadId, userId, clientThread) }, request.params.threadId, threadAccounts),
          history: indexedPage.history
        };
      } else {
        // Unknown native response size is not a safe fallback for a missing
        // local rollout. Wait for persistence instead of hydrating all turns.
        return reply.code(503).send({ code: "HISTORY_NOT_READY", error: "历史文件尚未同步，请稍后重试；为保护正在运行的会话，不会加载未知大小的完整历史。" });
      }
      result = sanitizeThreadPayloadForClient(result);
      const page = paginateThreadPayload(result, input.before, input.limit);
      return {
        ...page,
        thread: { ...asRecord(applyThreadPresentation(page.thread, presentation, modelPresentation)),
          answeredQuestionItemIds: store.answeredQuestionItemIds(request.params.threadId, userId),
          questionAnswers: questionAnswersForPage(store, request.params.threadId, userId, page.thread) }
      };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { threadId: string }; Querystring: { projectId?: string; itemId?: string } }>("/api/threads/:threadId/position", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const project = request.query.projectId ? store.getProject(request.query.projectId, userId) : null;
      if (request.query.projectId && !project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project?.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const itemId = request.query.itemId?.trim();
      if (!itemId) return reply.code(400).send({ error: "itemId is required." });
      const filePath = await findThreadJsonlPathById(request.params.threadId);
      if (!filePath) return reply.code(404).send({ error: "Thread history file not found." });
      await warmThreadIndex(filePath, request.params.threadId);
      const position = locateIndexedThreadItem(request.params.threadId, itemId);
      return position ? { data: position } : reply.code(404).send({ error: "Message was not found in the thread index." });
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Web citations in answers (private-use cite tokens) resolve to the URL and title
  // the hosted web tool recorded in the rollout; see citationIndex.ts.
  app.get<{ Params: { threadId: string }; Querystring: { projectId?: string; refs?: string; itemId?: string } }>("/api/threads/:threadId/citations", async (request, reply) => {
    try {
      const userId = userIdFromRequest(request, store);
      const threadId = request.params.threadId;
      const project = request.query.projectId ? store.getProject(request.query.projectId, userId) : null;
      if (request.query.projectId && !project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(threadId, userId, project?.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const refs = [...new Set(String(request.query.refs ?? "").split(",").map(ref => ref.trim()).filter(isCitationRef))].slice(0, 64);
      if (!refs.length || getClaudeService(bridge)?.owns(threadId)) return { data: {} };
      const filePath = await findThreadJsonlPathById(threadId);
      if (!filePath) return { data: {} };
      const itemId = request.query.itemId?.trim();
      let maxOffset: number | undefined;
      if (itemId) {
        await warmThreadIndex(filePath, threadId);
        maxOffset = indexedItemStartOffset(threadId, itemId) ?? undefined;
      }
      const data: CitationMap = await resolveCitationRefs(filePath, refs, maxOffset);
      let missing = refs.filter(ref => !data[ref]);
      if (missing.length) {
        for (const ancestor of await branchHistoryAncestors(filePath, threadId, parentId => store.getThreadOwner(parentId)?.userId === userId).catch(() => [])) {
          Object.assign(data, await resolveCitationRefs(ancestor.file, missing, ancestor.maxOffset));
          missing = missing.filter(ref => !data[ref]);
          if (!missing.length) break;
        }
      }
      reply.header("Cache-Control", "private, max-age=30");
      return { data };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Site icons for citation chips, fetched by the server from a fixed icon service
  // and cached; only raster images are ever returned (see faviconProxy.ts).
  app.get<{ Params: { domain: string } }>("/api/favicons/:domain", async (request, reply) => {
    userIdFromRequest(request, store);
    const icon = await siteFavicon(request.params.domain);
    if (!icon) return reply.code(404).header("Cache-Control", "private, max-age=86400").send({ error: "No icon for this site." });
    return reply
      .header("Content-Type", icon.type)
      .header("Cache-Control", "private, max-age=604800")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'")
      .send(icon.body);
  });

  app.get<{ Params: { threadId: string; itemId: string }; Querystring: { projectId?: string } }>("/api/threads/:threadId/items/:itemId/output", async (request, reply) => {
    try {
      reply.header("Cache-Control", "private, max-age=300");
      const userId = userIdFromRequest(request, store);
      const project = request.query.projectId ? store.getProject(request.query.projectId, userId) : null;
      if (request.query.projectId && !project) return reply.code(404).send({ error: "Project not found." });
      if (!store.userCanAccessThread(request.params.threadId, userId, project?.id)) {
        return reply.code(403).send({ error: "Thread is not visible for this logged-in user." });
      }
      const claude=getClaudeService(bridge);
      const timelineItem=store.readTimelineItem(request.params.threadId, request.params.itemId);
      const filePath=claude?.owns(request.params.threadId)?null:await findThreadJsonlPathById(request.params.threadId);
      const transfer=claude?displayTransfer(claude.storage,request.params.threadId,userId):null;
      const displayed=transfer?migrationDisplayItem(claude!.storage,transfer,request.params.itemId):null;
      const indexedItem=displayed??(filePath?await readBranchHistoryItem(filePath,request.params.threadId,request.params.itemId,parentId=>store.getThreadOwner(parentId)?.userId===userId):null);
      const item=indexedItem??timelineItem??(claude?.owns(request.params.threadId)?await claude.historyItem(request.params.threadId,request.params.itemId):null);
      if (!item) return reply.code(404).send({ error: "Tool output was not found in the thread index." });
      const output = typeof item.aggregatedOutput === "string"
        ? item.aggregatedOutput
        : typeof item.output === "string" ? item.output : "";
      return { data: { output, bytes: Buffer.byteLength(output) } };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
