import fs from "node:fs/promises";
import path from "node:path";
import type { AccountPoolBridge } from "./accountPoolBridge.js";
import { removeOlderCopiesForThread } from "./capacityCopyCleanup.js";
import { createCrossAccountForkSnapshot } from "./crossAccountFork.js";
import { findThreadJsonlPathById } from "./threadFallback.js";

/** Move a stopped thread without changing its web/native id or rebuilding a
 * prompt summary. The source rollout is immutable; the target gets a private
 * legacy-compatible snapshot and must accept the resume before sticky routing
 * is changed by AccountPoolBridge. `targetAccountId` must still be one of the
 * pool's capacity candidates (not excluded, routable, serving the model). */
export async function migrateThreadForCapacity(options: {
  bridge: AccountPoolBridge;
  threadId: string;
  model: string;
  targetAccountId: string;
  excludedAccountIds: ReadonlySet<string>;
  resumeParams: Record<string, unknown>;
  allowedAccountId?: string | null;
  /** Open-file scan used before deleting older copies on the target (tests). */
  openFiles?: () => Promise<Set<string>>;
}): Promise<{ sourceAccountId: string; targetAccountId: string } | null> {
  const { bridge, threadId, model } = options;
  if (options.allowedAccountId && options.targetAccountId !== options.allowedAccountId) return null;
  const routing = bridge.getCapacityFailoverRoutingDecision(threadId, model, options.excludedAccountIds, options.targetAccountId);
  if (!routing) return null;
  const sourceSessionsRoot = path.join(routing.sourceAccount.codexHome, "sessions");
  const sourcePath = await findThreadJsonlPathById(threadId, sourceSessionsRoot);
  if (!sourcePath) throw new Error("容量切换找不到当前账号的原生会话文件，未改变账号绑定。");
  const snapshot = await createCrossAccountForkSnapshot(sourcePath, sourceSessionsRoot);
  let targetPath: string | null = null;
  try {
    targetPath = await durableTargetCopy(snapshot.path, routing.targetAccount.codexHome, threadId);
    await bridge.resumeThreadOnAccount(routing.targetAccount.id, {
      ...options.resumeParams,
      threadId,
      path: targetPath,
      excludeTurns: true
    });
    // One copy per thread and account: older copies left by earlier switches only confuse lookups.
    await removeOlderCopiesForThread({ sessionsRoot: path.join(routing.targetAccount.codexHome, "sessions"), threadId, keepPath: targetPath, openFiles: options.openFiles })
      .catch(error => console.warn("[capacity.copy_cleanup]", JSON.stringify({ event: "after_switch_failed", threadId, error: error instanceof Error ? error.message : String(error) })));
    return { sourceAccountId: routing.sourceAccount.id, targetAccountId: routing.targetAccount.id };
  } catch (error) {
    if (targetPath) await fs.unlink(targetPath).catch(() => undefined);
    throw error;
  } finally {
    await snapshot.remove();
  }
}

async function durableTargetCopy(snapshotPath: string, targetCodexHome: string, threadId: string): Promise<string> {
  const now = new Date();
  const directory = path.join(targetCodexHome, "sessions", String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const target = path.join(directory, `rollout-${stamp}-${process.pid}-${threadId}.jsonl`);
  await fs.copyFile(snapshotPath, target, fs.constants.COPYFILE_EXCL);
  await fs.chmod(target, 0o600);
  return target;
}
