import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupSupersededCopies, failoverCopyThreadId, openFilePaths, removeOlderCopiesForThread } from "./capacityCopyCleanup.js";

const T = (n: number) => `0000000${n}-1111-4222-8333-444444444444`;
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
let root: string;

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "copy-cleanup-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** Writes a rollout under <root>/<account>/sessions/2026/12/0X and backdates it. */
function rollout(account: string, name: string, ageMs: number, bytes = 10): string {
  const directory = path.join(root, account, "sessions", "2026", "12", "06");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  fs.writeFileSync(file, "x".repeat(bytes));
  const at = new Date(NOW - ageMs);
  fs.utimesSync(file, at, at);
  return file;
}
const copyName = (thread: string, stamp = "2026-12-06T02-18-33-123Z", pid = 4242) => `rollout-${stamp}-${pid}-${thread}.jsonl`;
const nativeName = (thread: string) => `rollout-2026-12-01T10-18-33-${thread}.jsonl`;
const accounts = () => ["a", "b"].map(id => ({ id, codexHome: path.join(root, id) }));
const exists = (file: string) => fs.existsSync(file);
const quiet = () => undefined;

describe("capacity failover copy names", () => {
  it("recognises only the failover copy format", () => {
    expect(failoverCopyThreadId(copyName(T(1)))).toBe(T(1));
    expect(failoverCopyThreadId(`${copyName(T(1))}.zst`)).toBe(T(1));
    expect(failoverCopyThreadId(nativeName(T(1)))).toBeNull();
    expect(failoverCopyThreadId(`rollout-2026-12-06T02-18-33-${T(1)}.jsonl`)).toBeNull();
    expect(failoverCopyThreadId(`rollout-2026-12-06T02-18-33-123Z-${T(1)}.jsonl`)).toBeNull(); // no pid
  });
});

describe("after a switch", () => {
  it("removes older copies of the thread on the target account, never the new copy, a native rollout or an open file", async () => {
    const native = rollout("b", nativeName(T(1)), 9 * DAY);
    const older = rollout("b", copyName(T(1), "2026-12-05T01-00-00-000Z"), 2 * DAY);
    const openCopy = rollout("b", copyName(T(1), "2026-12-05T02-00-00-000Z", 77), 2 * DAY);
    const other = rollout("b", copyName(T(2)), 2 * DAY);
    const fresh = rollout("b", copyName(T(1), "2026-12-10T11-59-59-999Z"), 0);
    const result = await removeOlderCopiesForThread({ sessionsRoot: path.join(root, "b", "sessions"), threadId: T(1), keepPath: fresh,
      openFiles: async () => new Set([openCopy]), log: quiet });
    expect(result).toEqual({ deleted: [older], freedBytes: 10, skippedOpen: [openCopy] });
    expect([native, openCopy, other, fresh].every(exists)).toBe(true);
    expect(exists(older)).toBe(false);
  });
});

describe("daily cleanup", () => {
  it("deletes only superseded, old, closed copies and never a native rollout or a thread's latest history", async () => {
    // T1: native on a, current copy on b (the only copy there) -> both kept.
    const t1Native = rollout("a", nativeName(T(1)), 20 * DAY);
    const t1Copy = rollout("b", copyName(T(1)), 2 * DAY);
    // T2: old copy on a, moved on to b where a newer copy lives -> a's copy goes.
    const t2Old = rollout("a", copyName(T(2), "2026-12-04T00-00-00-000Z"), 6 * DAY);
    const t2New = rollout("b", copyName(T(2), "2026-12-07T00-00-00-000Z"), 3 * DAY);
    // T3: two copies on its current account b -> the older goes.
    const t3Older = rollout("b", copyName(T(3), "2026-12-03T00-00-00-000Z"), 7 * DAY);
    const t3Newer = rollout("b", copyName(T(3), "2026-12-08T00-00-00-000Z"), 2 * DAY);
    // T4: bound to b, but a's copy is the most recently written rollout of T4 anywhere -> kept.
    const t4Native = rollout("b", nativeName(T(4)), 9 * DAY);
    const t4Copy = rollout("a", copyName(T(4)), 2 * DAY);
    // T5: superseded but changed within 24 h -> kept.
    const t5Recent = rollout("a", copyName(T(5)), 3 * 60 * 60_000);
    rollout("b", copyName(T(5), "2026-12-10T11-00-00-000Z"), 60 * 60_000);
    // T6: superseded and old but held open -> kept.
    const t6Open = rollout("a", copyName(T(6)), 3 * DAY);
    rollout("b", copyName(T(6), "2026-12-09T00-00-00-000Z"), 2 * DAY);
    // T7: binding unknown -> kept.
    const t7Copy = rollout("a", copyName(T(7)), 5 * DAY);
    rollout("b", nativeName(T(7)), 1 * DAY);
    // A native rollout superseded by a copy elsewhere is never a candidate.
    const t2NativeOnA = rollout("a", nativeName(T(2)), 30 * DAY);

    const binding: Record<string, string> = { [T(1)]: "b", [T(2)]: "b", [T(3)]: "b", [T(4)]: "b", [T(5)]: "b", [T(6)]: "b" };
    const options = { accounts: accounts(), currentAccountOf: (id: string) => binding[id] ?? null, now: NOW, openFiles: async () => new Set([t6Open]), log: quiet };

    const dry = await cleanupSupersededCopies({ ...options, dryRun: true });
    expect(dry.deleted.map(entry => entry.path).sort()).toEqual([t2Old, t3Older].sort());
    expect([t2Old, t3Older].every(exists)).toBe(true); // a dry run deletes nothing

    const report = await cleanupSupersededCopies(options);
    expect(report).toMatchObject({ dryRun: false, freedBytes: 20, skippedOpen: 1, skippedRecent: 1, keptUnknownBinding: 1 });
    expect(report.deleted).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: t2Old, accountId: "a", reason: "moved_away" }),
      expect.objectContaining({ path: t3Older, accountId: "b", reason: "newer_copy" })
    ]));
    expect(exists(t2Old) || exists(t3Older)).toBe(false);
    expect([t1Native, t1Copy, t2New, t3Newer, t4Native, t4Copy, t5Recent, t6Open, t7Copy, t2NativeOnA].every(exists)).toBe(true);
  });
});

describe("open file scan", () => {
  it("reads the targets of /proc/<pid>/fd links and skips other entries", async () => {
    const proc = path.join(root, "proc");
    const target = rollout("a", copyName(T(1)), 0);
    fs.mkdirSync(path.join(proc, "123", "fd"), { recursive: true });
    fs.mkdirSync(path.join(proc, "self-not-a-pid", "fd"), { recursive: true });
    fs.symlinkSync(target, path.join(proc, "123", "fd", "7"));
    fs.symlinkSync("socket:[123]", path.join(proc, "123", "fd", "8"));
    expect([...await openFilePaths(proc)]).toEqual([target]);
  });
});
