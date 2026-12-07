/** Removal of capacity-failover rollout copies that nothing reads any more.
 *
 * A capacity switch (capacityFailover.ts) writes a private copy of the conversation into the
 * target account: sessions/YYYY/MM/DD/rollout-<UTC ISO with ms>Z-<pid>-<threadId>.jsonl. Native
 * Codex rollouts are named rollout-<local time>-<threadId>.jsonl (no milliseconds, no "Z", no
 * pid) and are never touched here. Copies pile up: every switch adds one, a thread that comes
 * back to an account gets a second one there, and history lookups pick by mtime.
 *
 * - Right after a switch, older copies of the same thread on the target account are removed, so an
 *   account holds one copy per thread (removeOlderCopiesForThread).
 * - At startup and once a day, copies that were superseded are removed: the thread is now bound to
 *   another account, or the same account has a newer copy of it. A copy is kept when the thread's
 *   binding is unknown, when it is the most recently written rollout of its thread anywhere, when
 *   it changed within the last 24 hours, or when any process holds it open (/proc/<pid>/fd).
 * CODEX_WEB_CAPACITY_COPY_CLEANUP=0 turns the daily pass off; CODEX_WEB_CAPACITY_COPY_CLEANUP_DRY_RUN=1
 * only logs what it would delete. */
import fs from "node:fs/promises";
import path from "node:path";
import { invalidateSessionPathIndex } from "./threadFallback.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const FAILOVER_COPY_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-\\d+-(${UUID})\\.jsonl(?:\\.zst)?$`, "i");
const ROLLOUT_NAME = new RegExp(`^rollout-.*?(${UUID})\\.jsonl(?:\\.zst)?$`, "i");
export const COPY_CLEANUP_MIN_AGE_MS = 24 * 60 * 60_000;
export const COPY_CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
export const COPY_CLEANUP_INITIAL_DELAY_MS = 10 * 60_000;

export function failoverCopyThreadId(name: string): string | null {
  return FAILOVER_COPY_NAME.exec(name)?.[1]?.toLowerCase() ?? null;
}

interface RolloutFile { path: string; name: string; threadId: string; copy: boolean; mtimeMs: number; size: number }

type Log = (event: string, detail: Record<string, unknown>) => void;
const defaultLog: Log = (event, detail) => console.info(`[capacity.copy_cleanup] ${JSON.stringify({ event, ...detail })}`);

/** Every path any process holds open, from /proc/<pid>/fd (processes we may not inspect are skipped). */
export async function openFilePaths(procRoot = "/proc"): Promise<Set<string>> {
  const open = new Set<string>();
  const pids = (await fs.readdir(procRoot).catch(() => [] as string[])).filter(name => /^\d+$/.test(name));
  for (const pid of pids) {
    const fdDir = path.join(procRoot, pid, "fd");
    const fds = await fs.readdir(fdDir).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await fs.readlink(path.join(fdDir, fd)).catch(() => null);
      if (target && target.startsWith("/")) open.add(target.replace(/ \(deleted\)$/, ""));
    }
  }
  return open;
}

async function listRollouts(root: string, threadId?: string): Promise<RolloutFile[]> {
  const found: RolloutFile[] = [];
  async function walk(directory: string): Promise<void> {
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(target); continue; }
      if (!entry.isFile()) continue;
      const match = ROLLOUT_NAME.exec(entry.name);
      if (!match) continue;
      const id = match[1].toLowerCase();
      if (threadId && id !== threadId.toLowerCase()) continue;
      const stat = await fs.lstat(target).catch(() => null);
      if (!stat?.isFile()) continue;
      found.push({ path: target, name: entry.name, threadId: id, copy: FAILOVER_COPY_NAME.test(entry.name), mtimeMs: stat.mtimeMs, size: stat.size });
    }
  }
  await walk(root);
  return found;
}

async function isOpen(file: string, open: Set<string>): Promise<boolean> {
  if (open.has(file)) return true;
  const real = await fs.realpath(file).catch(() => file);
  return open.has(real);
}

/** After a switch: delete the other failover copies of `threadId` under `sessionsRoot` (never `keepPath`,
 *  never a native rollout, never an open file). */
export async function removeOlderCopiesForThread(options: {
  sessionsRoot: string; threadId: string; keepPath: string;
  openFiles?: () => Promise<Set<string>>; log?: Log;
}): Promise<{ deleted: string[]; freedBytes: number; skippedOpen: string[] }> {
  const log = options.log ?? defaultLog;
  const keep = path.resolve(options.keepPath);
  const copies = (await listRollouts(options.sessionsRoot, options.threadId)).filter(file => file.copy && path.resolve(file.path) !== keep && path.resolve(file.path) !== `${keep}.zst`);
  const result = { deleted: [] as string[], freedBytes: 0, skippedOpen: [] as string[] };
  if (!copies.length) return result;
  const open = await (options.openFiles ?? openFilePaths)();
  for (const file of copies) {
    if (await isOpen(file.path, open)) { result.skippedOpen.push(file.path); continue; }
    try {
      await fs.unlink(file.path);
      result.deleted.push(file.path);
      result.freedBytes += file.size;
    } catch (error) {
      log("unlink_failed", { path: file.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (result.deleted.length) invalidateSessionPathIndex();
  log("after_switch", { threadId: options.threadId, deleted: result.deleted.length, freedBytes: result.freedBytes, skippedOpen: result.skippedOpen.length });
  return result;
}

export interface CopyCleanupReport {
  dryRun: boolean;
  scannedFiles: number;
  copies: number;
  deleted: Array<{ path: string; accountId: string; threadId: string; bytes: number; reason: "moved_away" | "newer_copy" }>;
  freedBytes: number;
  skippedOpen: number;
  skippedRecent: number;
  keptUnknownBinding: number;
}

/** The daily pass over every account's sessions directory. */
export async function cleanupSupersededCopies(options: {
  accounts: ReadonlyArray<{ id: string; codexHome: string }>;
  /** The account the thread is bound to now; null when unknown (its copies are kept). */
  currentAccountOf: (threadId: string) => string | null;
  now?: number; minAgeMs?: number; dryRun?: boolean;
  openFiles?: () => Promise<Set<string>>; log?: Log;
}): Promise<CopyCleanupReport> {
  const log = options.log ?? defaultLog;
  const now = options.now ?? Date.now();
  const minAgeMs = options.minAgeMs ?? COPY_CLEANUP_MIN_AGE_MS;
  const report: CopyCleanupReport = { dryRun: Boolean(options.dryRun), scannedFiles: 0, copies: 0, deleted: [], freedBytes: 0, skippedOpen: 0, skippedRecent: 0, keptUnknownBinding: 0 };
  const files: Array<RolloutFile & { accountId: string }> = [];
  for (const account of options.accounts) {
    for (const file of await listRollouts(path.join(account.codexHome, "sessions"))) files.push({ ...file, accountId: account.id });
  }
  report.scannedFiles = files.length;
  const newest = new Map<string, number>();
  for (const file of files) newest.set(file.threadId, Math.max(newest.get(file.threadId) ?? 0, file.mtimeMs));
  const newerCopy = (file: RolloutFile & { accountId: string }) => files.some(other => other !== file && other.copy && other.accountId === file.accountId
    && other.threadId === file.threadId && (other.mtimeMs > file.mtimeMs || other.mtimeMs === file.mtimeMs && other.name > file.name));
  let open: Set<string> | null = null;
  for (const file of files) {
    if (!file.copy) continue;
    report.copies += 1;
    const current = options.currentAccountOf(file.threadId);
    if (!current) { report.keptUnknownBinding += 1; continue; }
    const reason = current !== file.accountId ? "moved_away" : newerCopy(file) ? "newer_copy" : null;
    if (!reason) continue;
    // Never the latest history of the conversation, whatever the binding says.
    if (file.mtimeMs >= (newest.get(file.threadId) ?? 0)) continue;
    if (now - file.mtimeMs < minAgeMs) { report.skippedRecent += 1; continue; }
    open ??= await (options.openFiles ?? openFilePaths)();
    if (await isOpen(file.path, open)) { report.skippedOpen += 1; continue; }
    if (!options.dryRun) {
      try { await fs.unlink(file.path); }
      catch (error) { log("unlink_failed", { path: file.path, error: error instanceof Error ? error.message : String(error) }); continue; }
    }
    report.deleted.push({ path: file.path, accountId: file.accountId, threadId: file.threadId, bytes: file.size, reason });
    report.freedBytes += file.size;
  }
  if (report.deleted.length && !options.dryRun) invalidateSessionPathIndex();
  log("daily", { dryRun: report.dryRun, scannedFiles: report.scannedFiles, copies: report.copies, deleted: report.deleted.length, freedBytes: report.freedBytes,
    skippedOpen: report.skippedOpen, skippedRecent: report.skippedRecent, keptUnknownBinding: report.keptUnknownBinding,
    files: report.deleted.slice(0, 50).map(entry => ({ accountId: entry.accountId, threadId: entry.threadId, bytes: entry.bytes, reason: entry.reason, name: path.basename(entry.path) })) });
  return report;
}

export function capacityCopyCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_WEB_CAPACITY_COPY_CLEANUP?.trim() !== "0";
}

export function capacityCopyCleanupDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_WEB_CAPACITY_COPY_CLEANUP_DRY_RUN?.trim() === "1";
}

/** Runs the daily pass shortly after startup and then every 24 hours; returns a stop function. */
export function scheduleCapacityCopyCleanup(options: Omit<Parameters<typeof cleanupSupersededCopies>[0], "accounts" | "now"> & {
  accounts: () => ReadonlyArray<{ id: string; codexHome: string }>;
  initialDelayMs?: number; intervalMs?: number;
}): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void cleanupSupersededCopies({ ...options, accounts: options.accounts() })
      .catch(error => (options.log ?? defaultLog)("failed", { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { running = false; });
  };
  const first = setTimeout(run, options.initialDelayMs ?? COPY_CLEANUP_INITIAL_DELAY_MS);
  const every = setInterval(run, options.intervalMs ?? COPY_CLEANUP_INTERVAL_MS);
  first.unref?.(); every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
