import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { migrateThreadForCapacity } from "./capacityFailover.js";
import type { AccountPoolBridge } from "./accountPoolBridge.js";

const threadId = "01a24c20-3150-7772-a14c-21d2ae337a3a";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

it("resumes an immutable source under the same thread id and retains the target's durable copy", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "capacity-failover-"));
  try {
    const sourceHome = path.join(root, "account-a");
    const sessions = path.join(sourceHome, "sessions");
    const directory = path.join(sessions, "2026", "12", "07");
    const sourcePath = path.join(directory, `rollout-2026-12-07T00-00-00-${threadId}.jsonl`);
    const source = `${JSON.stringify({ type: "session_meta", payload: { id: threadId, history_mode: "paginated" } })}\n`
      + `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "original native history" }] } })}\n`;
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(sourcePath, source, { mode: 0o600 });
    const beforeHash = sha(source);
    // The target already holds a copy from an earlier switch, and a native rollout of its own.
    const targetDirectory = path.join(root, "account-b", "sessions", "2026", "12", "01");
    await fs.mkdir(targetDirectory, { recursive: true });
    const staleCopy = path.join(targetDirectory, `rollout-2026-12-01T00-00-00-000Z-17-${threadId}.jsonl`);
    const targetNative = path.join(targetDirectory, `rollout-2026-11-30T10-00-00-${threadId}.jsonl`);
    await fs.writeFile(staleCopy, source);
    await fs.writeFile(targetNative, source);
    let resumeParams: Record<string, unknown> | null = null;
    const bridge = {
      getCapacityFailoverRoutingDecision: vi.fn(() => ({
        sourceAccount: { id: "account-a", label: "A", codexHome: sourceHome },
        targetAccount: { id: "account-b", label: "B", codexHome: path.join(root, "account-b") }
      })),
      resumeThreadOnAccount: vi.fn(async (_accountId: string, params: Record<string, unknown>) => {
        resumeParams = params;
        const snapshot = await fs.readFile(String(params.path), "utf8");
        expect(JSON.parse(snapshot.split("\n")[0]).payload).toMatchObject({ id: threadId, history_mode: "legacy" });
        expect(snapshot).toContain("original native history");
        return { thread: { id: threadId } };
      })
    } as unknown as AccountPoolBridge;

    await expect(migrateThreadForCapacity({ bridge, threadId, model: "gpt-6.2-sol", targetAccountId: "account-b", excludedAccountIds: new Set(["account-a"]), resumeParams: { cwd: "/work" }, openFiles: async () => new Set() }))
      .resolves.toEqual({ sourceAccountId: "account-a", targetAccountId: "account-b" });
    expect(resumeParams).toMatchObject({ threadId, cwd: "/work", excludeTurns: true });
    expect(String(resumeParams!.path)).toContain(path.join("account-b", "sessions"));
    expect((await fs.stat(String(resumeParams!.path))).isFile()).toBe(true);
    expect(sha(await fs.readFile(sourcePath, "utf8"))).toBe(beforeHash);
    await expect(fs.stat(staleCopy)).rejects.toThrow(); // one copy per thread and account
    expect((await fs.stat(targetNative)).isFile()).toBe(true);
    expect((bridge.getCapacityFailoverRoutingDecision as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([threadId, "gpt-6.2-sol", new Set(["account-a"]), "account-b"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("refuses a target outside the user's allowed account without touching any rollout", async () => {
  const bridge = { getCapacityFailoverRoutingDecision: vi.fn(), resumeThreadOnAccount: vi.fn() } as unknown as AccountPoolBridge;
  await expect(migrateThreadForCapacity({ bridge, threadId, model: "gpt-6.2-sol", targetAccountId: "account-b", excludedAccountIds: new Set(),
    allowedAccountId: "account-c", resumeParams: {} })).resolves.toBeNull();
  expect(bridge.getCapacityFailoverRoutingDecision).not.toHaveBeenCalled();
  expect(bridge.resumeThreadOnAccount).not.toHaveBeenCalled();
});
