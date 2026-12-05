import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectStore } from "./db.js";
import {
  importStagedUserHandoff,
  removeStagedUserHandoff,
  stageUserHandoffExport,
  userHandoffFormat,
  userHandoffVersion,
  type UserHandoffSession
} from "./userHandoff.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rollout = (id: string) => `2026/12/05/rollout-2026-12-05T00-00-00-${id}.jsonl`;

let root: string;
let store: ProjectStore;
let projectRoot: string;
let targetHome: string;
let extracted: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "user-handoff-"));
  store = new ProjectStore(path.join(root, "store.sqlite"));
  projectRoot = path.join(root, "projects");
  targetHome = path.join(root, "target-home");
  extracted = path.join(root, "extracted");
  fs.mkdirSync(path.join(extracted, "sessions"), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeManifest(sessions: Array<Partial<UserHandoffSession>>, overrides: Record<string, unknown> = {}): void {
  fs.writeFileSync(path.join(extracted, "manifest.json"), JSON.stringify({
    format: userHandoffFormat, version: userHandoffVersion, exportedAt: "2026-12-05T00:00:00.000Z",
    sourceLabel: "Lab", userId: "alice", sourceOwnedThreadCount: sessions.length, sessions, skippedThreadIds: [],
    ...overrides
  }));
}

function writeArchiveSession(relative: string, body: string): void {
  const file = path.join(extracted, "sessions", relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function listFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

const importAs = (userId: string, options: { overwriteExisting?: boolean } = {}) =>
  importStagedUserHandoff(store, userId, extracted, projectRoot, { targetCodexHome: targetHome, ...options });

describe("importStagedUserHandoff", () => {
  it("copies sessions privately, records ownership and keeps local copies unless overwriting", async () => {
    const id = uuid(1);
    writeArchiveSession(rollout(id), '{"from":"source"}\n');
    writeManifest([{ threadId: id, sessionRelativePath: rollout(id), sourceName: "  Source title  " }]);

    const first = await importAs("alice");
    const destination = path.join(targetHome, "sessions", rollout(id));
    expect(first).toMatchObject({ sourceLabel: "Lab", importedThreadIds: [id], alreadyPresentThreadIds: [], sourceSessionCount: 1, threadNames: [{ threadId: id, name: "Source title" }] });
    expect(fs.readFileSync(destination, "utf8")).toBe('{"from":"source"}\n');
    expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
    expect(listFiles(path.join(targetHome, "sessions"))).toEqual([rollout(id)]);
    const projectDirectory = path.join(projectRoot, "codex_zerotier_remote", "users", "alice", "migrated-from-Lab");
    expect(store.getThreadOwner(id)).toMatchObject({ userId: "alice", projectId: first.projectId, rootPath: projectDirectory });
    expect(fs.statSync(projectDirectory).isDirectory()).toBe(true);

    fs.writeFileSync(destination, "local edits\n");
    const again = await importAs("alice");
    expect(again).toMatchObject({ importedThreadIds: [], alreadyPresentThreadIds: [id], projectId: first.projectId });
    expect(fs.readFileSync(destination, "utf8")).toBe("local edits\n");

    const overwritten = await importAs("alice", { overwriteExisting: true });
    expect(overwritten.importedThreadIds).toEqual([id]);
    expect(fs.readFileSync(destination, "utf8")).toBe('{"from":"source"}\n');
    expect(listFiles(path.join(targetHome, "sessions"))).toEqual([rollout(id)]);
  });

  it.each([
    "../escape.jsonl",
    "../../escape.jsonl",
    "2026/../../escape.jsonl",
    "2026\\..\\..\\escape.jsonl",
    "/tmp/escape.jsonl",
    "\\tmp\\escape.jsonl",
    "./2026/a.jsonl",
    "2026//a.jsonl",
    "2026/a.jsonl/",
    "2026/a.txt",
    ""
  ])("rejects a manifest session path %j that is not a plain relative .jsonl path", async (relative) => {
    writeArchiveSession("2026/a.jsonl", "x\n");
    writeManifest([{ threadId: uuid(1), sessionRelativePath: relative }]);
    await expect(importAs("alice")).rejects.toThrow("迁移包包含无效或重复会话。");
    expect(listFiles(targetHome)).toEqual([]);
    expect(fs.existsSync(path.join(root, "escape.jsonl"))).toBe(false);
  });

  it.each<[string, Array<Partial<UserHandoffSession>> | unknown, Record<string, unknown>, string]>([
    ["thread id with a path separator", [{ threadId: "../t", sessionRelativePath: "a.jsonl" }], {}, "迁移包包含无效或重复会话。"],
    ["thread id with a space", [{ threadId: "t 1", sessionRelativePath: "a.jsonl" }], {}, "迁移包包含无效或重复会话。"],
    ["duplicate thread id", [{ threadId: "t1", sessionRelativePath: "a.jsonl" }, { threadId: "t1", sessionRelativePath: "b.jsonl" }], {}, "迁移包包含无效或重复会话。"],
    ["non-object session entry", ["a.jsonl"], {}, "迁移包会话条目无效。"],
    ["another user's manifest", [], { userId: "bob" }, "迁移包格式或用户不匹配。"],
    ["unknown format", [], { format: "tarball" }, "迁移包格式或用户不匹配。"],
    ["future version", [], { version: 2 }, "迁移包格式或用户不匹配。"],
    ["sessions not an array", { length: 0 }, {}, "迁移包格式或用户不匹配。"]
  ])("rejects a manifest with %s", async (_label, sessions, overrides, message) => {
    writeManifest(sessions as Array<Partial<UserHandoffSession>>, overrides);
    await expect(importAs("alice")).rejects.toThrow(message);
    expect(listFiles(targetHome)).toEqual([]);
  });

  it("rejects invalid importing user ids before reading the archive", async () => {
    for (const userId of ["", "   ", "a\nb", "a\0b", "x".repeat(129)]) {
      await expect(importAs(userId)).rejects.toThrow("迁移用户名无效。");
    }
  });

  it("refuses symlinked or non-regular session files inside the archive", async () => {
    const secret = path.join(root, "secret.jsonl");
    fs.writeFileSync(secret, "host secret\n");
    fs.mkdirSync(path.join(extracted, "sessions", "2026"), { recursive: true });
    fs.symlinkSync(secret, path.join(extracted, "sessions", "2026", "link.jsonl"));
    fs.mkdirSync(path.join(extracted, "sessions", "2026", "dir.jsonl"));
    for (const relative of ["2026/link.jsonl", "2026/dir.jsonl", "2026/missing.jsonl"]) {
      writeManifest([{ threadId: "t1", sessionRelativePath: relative }]);
      await expect(importAs("alice")).rejects.toThrow("迁移包缺少会话文件：t1");
    }
    expect(listFiles(targetHome)).toEqual([]);
  });

  it("refuses to replace a destination that is a symlink and leaves its target untouched", async () => {
    const id = uuid(2);
    writeArchiveSession(rollout(id), "from archive\n");
    writeManifest([{ threadId: id, sessionRelativePath: rollout(id) }]);
    const victim = path.join(root, "victim.txt");
    fs.writeFileSync(victim, "do not touch\n");
    const destination = path.join(targetHome, "sessions", rollout(id));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(victim, destination);
    await expect(importAs("alice", { overwriteExisting: true })).rejects.toThrow(`目标端会话路径不是普通文件：${id}`);
    expect(fs.readFileSync(victim, "utf8")).toBe("do not touch\n");
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
  });

  it("validates every session before copying any, so another user's thread aborts the whole import", async () => {
    const mine = uuid(3), theirs = uuid(4);
    store.ensureUser("bob");
    const bobProject = store.createProject({ userId: "bob", name: "bob", rootPath: path.join(root, "bob") });
    store.registerThreadOwner({ threadId: theirs, userId: "bob", projectId: bobProject.id, rootPath: bobProject.rootPath });
    writeArchiveSession(rollout(mine), "mine\n");
    writeArchiveSession(rollout(theirs), "theirs\n");
    writeManifest([{ threadId: mine, sessionRelativePath: rollout(mine) }, { threadId: theirs, sessionRelativePath: rollout(theirs) }]);
    await expect(importAs("alice", { overwriteExisting: true })).rejects.toThrow(`目标端存在其他用户的同名会话：${theirs}`);
    expect(listFiles(targetHome)).toEqual([]);
    expect(store.getThreadOwner(mine)).toBeNull();
    expect(store.getThreadOwner(theirs)).toMatchObject({ userId: "bob" });
  });

  it("keeps the migrated project directory inside the user's workspace for hostile ids and labels", async () => {
    const id = uuid(5);
    writeArchiveSession(rollout(id), "x\n");
    writeManifest([{ threadId: id, sessionRelativePath: rollout(id) }], { userId: "../../evil", sourceLabel: "../../outside" });
    const result = await importAs("../../evil");
    const expected = path.join(projectRoot, "codex_zerotier_remote", "users", "evil", "migrated-from-outside");
    expect(store.getThreadOwner(id)?.rootPath).toBe(expected);
    expect(result.projectName).toBe("../../outside 迁移会话");
    expect(fs.existsSync(path.join(root, "outside"))).toBe(false);

    const codex1 = uuid(6);
    writeArchiveSession(rollout(codex1), "x\n");
    writeManifest([{ threadId: codex1, sessionRelativePath: rollout(codex1) }], { sourceLabel: "Codex1" });
    await importAs("alice");
    expect(store.getThreadOwner(codex1)?.rootPath).toBe(path.join(projectRoot, "codex_zerotier_remote", "users", "alice", "codex1-migrated"));
  });

  it("returns without creating a project when the archive has no sessions", async () => {
    writeManifest([], { skippedThreadIds: ["kept", "../dropped"], sourceOwnedThreadCount: 3 });
    expect(await importAs("alice")).toMatchObject({ projectId: null, sourceOwnedThreadCount: 3, sourceSessionCount: 0, skippedThreadIds: ["kept"] });
    expect(fs.existsSync(projectRoot)).toBe(false);
  });

  // 已知问题（下面三项）：会话路径只做了字符串级检查（assertPathInside + lstat 最后一级），
  // manifest 也不检查是否为普通文件。迁移包内容来自 SSH 源端，而 /api/handoff/from-source
  // 允许请求体自选源主机、用户和应用目录。修复后把 it.fails 改回 it。
  it.fails("does not follow a symlinked directory inside the extracted archive", async () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "other.jsonl"), "another user's log\n");
    fs.symlinkSync(outside, path.join(extracted, "sessions", "linked"));
    writeManifest([{ threadId: "t1", sessionRelativePath: "linked/other.jsonl" }]);
    await expect(importAs("alice")).rejects.toThrow();
  });

  it.fails("binds each session file to its own thread id so it cannot overwrite another user's log", async () => {
    const bobThread = uuid(7);
    store.ensureUser("bob");
    const bobProject = store.createProject({ userId: "bob", name: "bob", rootPath: path.join(root, "bob") });
    store.registerThreadOwner({ threadId: bobThread, userId: "bob", projectId: bobProject.id, rootPath: bobProject.rootPath });
    const bobLog = path.join(targetHome, "sessions", rollout(bobThread));
    fs.mkdirSync(path.dirname(bobLog), { recursive: true });
    fs.writeFileSync(bobLog, "bob's history\n");
    writeArchiveSession(rollout(bobThread), "forged\n");
    writeManifest([{ threadId: "unrelated-id", sessionRelativePath: rollout(bobThread) }]);
    await importAs("alice", { overwriteExisting: true }).catch(() => undefined);
    expect(fs.readFileSync(bobLog, "utf8")).toBe("bob's history\n");
  });

  it.fails("does not read a manifest that is a symlink out of the archive", async () => {
    const secret = path.join(root, "secret.txt");
    fs.writeFileSync(secret, "TOPSECRET-VALUE not json\n");
    fs.symlinkSync(secret, path.join(extracted, "manifest.json"));
    let message = "";
    try { await importAs("alice"); } catch (error) { message = (error as Error).message; }
    expect(message).not.toBe("");
    expect(message).not.toContain("TOPSECRET");
  });
});

describe("stageUserHandoffExport", () => {
  let sessionsRoot: string;
  beforeEach(() => {
    const codexHome = path.join(root, "source-home");
    sessionsRoot = path.join(codexHome, "sessions");
    fs.mkdirSync(sessionsRoot, { recursive: true });
    vi.stubEnv("CODEX_HOME", codexHome);
  });
  const sourceSession = (id: string, body: string) => {
    const file = path.join(sessionsRoot, rollout(id));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const own = (userId: string, threadId: string) => {
    store.ensureUser(userId);
    const rootPath = path.join(root, "workspaces", userId);
    const project = store.getProjectByRootPath(rootPath, userId) ?? store.createProject({ userId, name: userId, rootPath });
    store.registerThreadOwner({ threadId, userId, projectId: project.id, rootPath });
    return project;
  };

  it("stages only the user's visible regular-file sessions into a private archive directory", async () => {
    const [visible, deleted, missing, linked, aliased, foreign] = [1, 2, 3, 4, 5, 6].map(n => uuid(100 + n));
    sourceSession(visible, "visible\n");
    sourceSession(deleted, "deleted\n");
    sourceSession(aliased, "alias\n");
    sourceSession(foreign, "foreign\n");
    const secret = path.join(root, "secret.jsonl");
    fs.writeFileSync(secret, "host secret\n");
    fs.symlinkSync(secret, path.join(sessionsRoot, rollout(linked)));
    const project = own("wjm", visible);
    own("wjm", deleted);
    own("wjm", missing);
    own("wjm", linked);
    own("jiaming", aliased);
    own("bob", foreign);
    store.softDeleteThread(deleted, "wjm", project.id);

    const staged = await stageUserHandoffExport(store, " wjm ", " Lab\r\n ");
    try {
      expect(staged.manifest).toMatchObject({ format: userHandoffFormat, version: userHandoffVersion, userId: "wjm", sourceLabel: "Lab", sourceOwnedThreadCount: 4 });
      expect(staged.manifest.sessions.map(session => session.threadId).sort()).toEqual([visible, aliased].sort());
      expect([...staged.manifest.skippedThreadIds].sort()).toEqual([missing, linked].sort());
      const archived = path.join(staged.workDir, "sessions");
      expect(listFiles(archived).sort()).toEqual([rollout(visible), rollout(aliased)].sort());
      expect(fs.readFileSync(path.join(archived, rollout(visible)), "utf8")).toBe("visible\n");
      expect(fs.statSync(path.join(archived, rollout(visible))).mode & 0o777).toBe(0o600);
      expect(fs.statSync(staged.workDir).mode & 0o077).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(staged.workDir, "manifest.json"), "utf8"))).toEqual(staged.manifest);
      expect(fs.statSync(path.join(staged.workDir, "manifest.json")).mode & 0o777).toBe(0o600);
    } finally {
      await removeStagedUserHandoff(staged.workDir);
    }
    expect(fs.existsSync(staged.workDir)).toBe(false);
  });

  it("round-trips through import on another host", async () => {
    const id = uuid(201);
    sourceSession(id, '{"turn":1}\n');
    own("alice", id);
    const staged = await stageUserHandoffExport(store, "alice", "x".repeat(200));
    try {
      expect(staged.manifest.sourceLabel).toBe("x".repeat(96));
      const target = new ProjectStore(path.join(root, "target.sqlite"));
      try {
        const result = await importStagedUserHandoff(target, "alice", staged.workDir, projectRoot, { targetCodexHome: targetHome });
        expect(result.importedThreadIds).toEqual([id]);
        expect(fs.readFileSync(path.join(targetHome, "sessions", rollout(id)), "utf8")).toBe('{"turn":1}\n');
      } finally { target.close(); }
    } finally {
      await removeStagedUserHandoff(staged.workDir);
    }
  });

  it("rejects invalid user ids before staging anything", async () => {
    for (const userId of ["", "a\nb", "x".repeat(129)]) {
      await expect(stageUserHandoffExport(store, userId, "Lab")).rejects.toThrow("迁移用户名无效。");
    }
  });
});
