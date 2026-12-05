// User handoff: job state, source settings and archive import (moved verbatim from routes.ts).
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { CodexBridge } from "./codexBridge.js";
import { isAccountPoolBridge } from "./accountPoolBridge.js";
import { serverConfig } from "./config.js";
import type { ProjectStore } from "./db.js";
import { importStagedUserHandoff, type ImportedUserHandoff } from "./userHandoff.js";
import { shellQuote, cleanSshScalar } from "./localSendSsh.js";
import { execFileAsync } from "./routeUtils.js";

export const handoffInFlightUsers = new Set<string>();
type HandoffJobPhase = "connecting" | "transferring" | "extracting" | "importing" | "completed" | "failed";
type HandoffImportResult = Awaited<ReturnType<typeof importStagedUserHandoff>>;
export interface HandoffJob {
  id: string;
  userId: string;
  status: "running" | "completed" | "failed";
  phase: HandoffJobPhase;
  bytesTransferred: number;
  startedAt: string;
  updatedAt: string;
  result?: HandoffImportResult;
  message?: string;
  error?: string;
}
export const handoffJobs = new Map<string, HandoffJob>();
export const handoffJobIdsByUser = new Map<string, string>();
const handoffSourceSchema = z.object({
  sourceHost: z.string().trim().max(255).optional(),
  sourceUser: z.string().trim().max(64).optional(),
  sourceAppDir: z.string().trim().max(512).optional(),
  sourceLabel: z.string().trim().max(96).optional()
});

interface HandoffSourceSettings {
  host: string;
  user: string;
  appDir: string;
  label: string;
}

export function handoffSourceSettings(overrides: Partial<HandoffSourceSettings> = {}) {
  const host = cleanSshScalar(overrides.host ?? serverConfig.handoffSourceHost, "迁移主机");
  const user = cleanSshScalar(overrides.user ?? serverConfig.handoffSourceUser, "SSH 用户");
  const appDir = cleanSshScalar(overrides.appDir ?? serverConfig.handoffSourceAppDir, "应用目录");
  const label = cleanSshScalar(overrides.label ?? serverConfig.handoffSourceLabel, "迁移源");
  if (!host) {
    throw new Error("会话迁移尚未配置源主机连接。");
  }
  if (host.startsWith("-") || /\s/.test(host) || !user || user.startsWith("-") || /[\s@]/.test(user)) {
    throw new Error("迁移 SSH 配置无效。");
  }
  if (!path.isAbsolute(appDir) || /[\0\r\n]/.test(appDir)) {
    throw new Error("迁移应用目录无效。");
  }
  return { host, user, appDir, label };
}

export function parseHandoffSourceFromBody(rawBody: unknown): HandoffSourceSettings {
  const parsed = handoffSourceSchema.parse(rawBody ?? {});
  return {
    host: parsed.sourceHost ?? serverConfig.handoffSourceHost,
    user: parsed.sourceUser ?? serverConfig.handoffSourceUser,
    appDir: parsed.sourceAppDir ?? serverConfig.handoffSourceAppDir,
    label: parsed.sourceLabel ?? serverConfig.handoffSourceLabel
  };
}

function safeTarEntry(entry: string): boolean {
  const normalized = entry.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) {
    return false;
  }
  return normalized === "manifest.json" || normalized === "sessions" || normalized.startsWith("sessions/");
}

export async function extractHandoffArchive(archivePath: string, destination: string): Promise<void> {
  const listed = await execFileAsync("tar", ["-tzf", archivePath], { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  const entries = String(listed.stdout).split(/\r?\n/).filter(Boolean);
  if (!entries.includes("manifest.json") || entries.some((entry) => !safeTarEntry(entry))) {
    throw new Error("4090-left 返回了不安全的迁移包。");
  }
  await fs.promises.mkdir(destination, { recursive: true, mode: 0o700 });
  await execFileAsync(
    "tar",
    ["--no-same-owner", "--no-same-permissions", "-xzf", archivePath, "-C", destination],
    { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 }
  );
}

export async function receiveHandoffArchiveFromSource(
  userId: string,
  source: HandoffSourceSettings,
  onProgress?: (bytes: number) => void
): Promise<{ workDir: string; archivePath: string }> {
  const workRoot = path.join(serverConfig.dataDir, "handoffs");
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const workDir = fs.mkdtempSync(path.join(workRoot, "from-handoff-"));
  const archivePath = path.join(workDir, "handoff.tar.gz");
  const output = fs.createWriteStream(archivePath, { flags: "wx", mode: 0o600 });
  const sourceScript = path.join(source.appDir, "scripts", "export-user-sessions.sh");
  const remoteCommand = `CODEX_WEB_INSTANCE_LABEL=${shellQuote(source.label)} ${shellQuote(sourceScript)} ${shellQuote(userId)}`;
  const child = spawn(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", `${source.user}@${source.host}`, remoteCommand],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 16_384) {
      stderr += chunk.toString("utf8").slice(0, 16_384 - stderr.length);
    }
  });
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      onProgress?.(bytes);
      if (bytes > serverConfig.handoffMaxBytes) {
        callback(new Error(`迁移包超过限制（${Math.floor(serverConfig.handoffMaxBytes / 1024 / 1024)} MB）。`));
        return;
      }
      callback(null, chunk);
    }
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  try {
    const [exitCode] = await Promise.all([closed, pipeline(child.stdout, limiter, output)]);
    if (exitCode !== 0) {
      throw new Error(`会话导出失败：${stderr.trim() || `ssh exit ${exitCode ?? "unknown"}`}`);
    }
    if (bytes === 0) {
      throw new Error("未返回迁移包。");
    }
    return { workDir, archivePath };
  } catch (error) {
    child.kill("SIGTERM");
    fs.rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

export function handoffResultMessage(result: ImportedUserHandoff): string {
  return `已从 ${result.sourceLabel} 迁移 ${result.importedThreadIds.length} 个会话，已存在 ${result.alreadyPresentThreadIds.length} 个；源端可迁移会话 ${result.sourceSessionCount} 个。`;
}

export function importHandoffArchive(store: ProjectStore, bridge: CodexBridge, userId: string, extractedDirectory: string) {
  return importStagedUserHandoff(store, userId, extractedDirectory, serverConfig.projectRoot, {
    overwriteExisting: true,
    targetCodexHome: serverConfig.handoffTargetCodexHome || undefined
  }).then((result) => {
    if (serverConfig.handoffTargetAccountId && isAccountPoolBridge(bridge)) {
      bridge.assignThreadsToAccount(
        [...result.importedThreadIds, ...result.alreadyPresentThreadIds],
        serverConfig.handoffTargetAccountId
      );
    }
    return result;
  });
}
