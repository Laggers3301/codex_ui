import fs from "node:fs/promises";
import path from "node:path";
import type { AccountPoolBridge } from "./accountPoolBridge.js";
import { createCrossAccountForkSnapshot } from "./crossAccountFork.js";
import { findThreadJsonlPathById } from "./threadFallback.js";

/** Move a stopped thread without changing its web/native id or rebuilding a
 * prompt summary. The source rollout is immutable; the target gets a private
 * legacy-compatible snapshot and must accept the resume before sticky routing
 * is changed by AccountPoolBridge. */
export async function migrateThreadForCapacity(options: {
  bridge: AccountPoolBridge;
  threadId: string;
  model: string;
  triedAccountIds: ReadonlySet<string>;
  resumeParams: Record<string, unknown>;
  allowedAccountId?: string | null;
}): Promise<{ sourceAccountId: string; targetAccountId: string } | null> {
  const { bridge, threadId, model } = options;
  const routing = bridge.getCapacityFailoverRoutingDecision(threadId, model, options.triedAccountIds);
  if (!routing || options.allowedAccountId && routing.targetAccount.id !== options.allowedAccountId) return null;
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
