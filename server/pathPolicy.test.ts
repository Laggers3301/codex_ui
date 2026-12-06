import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { protectedPathReason, ProtectedPathError, resolveProjectFilePath, UploadOwnerError, type ProtectedPathRules, type UploadOwnerRestriction } from "./pathPolicy.js";

it("limits missing upload recovery to the original user's directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "upload-path-policy-"));
  try {
    const project = path.join(root, "project");
    const uploads = path.join(root, "uploads");
    const missing = path.join(uploads, "gxc", "old", "image.png");
    const otherUserImage = path.join(uploads, "gyj", "new", "image.png");
    await fs.mkdir(path.dirname(otherUserImage), { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(otherUserImage, "private");
    const options = { allowOutsideRoot: true, allowLegacyUploadRoots: [uploads] };

    expect(() => resolveProjectFilePath(project, missing, options)).toThrow("File does not exist.");

    const sameUserImage = path.join(uploads, "gxc", "recovered", "recovered.png");
    await fs.mkdir(path.dirname(sameUserImage), { recursive: true });
    await fs.writeFile(sameUserImage, "owned");
    expect(resolveProjectFilePath(project, path.join(uploads, "gxc", "old", "recovered.png"), options).filePath)
      .toBe(await fs.realpath(sameUserImage));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe("protected files", () => {
  let root: string;
  let rules: ProtectedPathRules;
  let project: string;
  let pool: string;
  const write = (file: string, text = "x") => { fsSync.mkdirSync(path.dirname(file), { recursive: true }); fsSync.writeFileSync(file, text); return file; };
  const read = (input: string, extra: Record<string, unknown> = {}) =>
    resolveProjectFilePath(project, input, { allowOutsideRoot: true, protectedRules: rules, ...extra });

  beforeEach(() => {
    root = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "protected-path-")));
    pool = path.join(root, "pool");
    project = path.join(root, "users", "alice");
    fsSync.mkdirSync(project, { recursive: true });
    rules = {
      deniedTrees: [path.join(pool, "data", "auth"), path.join(pool, "data", "backend", "device-authorizations"), path.join(root, "home", ".ssh")],
      sqliteDirectories: [path.join(pool, "data", "backend"), path.join(pool, "data", "reclaude")],
      runtimeRoots: [path.join(root, "runtime", "account-pool")]
    };
  });
  afterEach(() => { fsSync.rmSync(root, { recursive: true, force: true }); });

  it("classifies the deny list and leaves ordinary files alone", () => {
    const denied: Array<[string, string]> = [
      [path.join(pool, "data", "auth", "member-passwords.json"), "protected-directory"],
      [path.join(pool, "data", "auth", "member-provision-backups", "x.json"), "protected-directory"],
      [path.join(pool, "data", "backend", "device-authorizations", "id", "home", "previous-auth.json"), "protected-directory"],
      [path.join(root, "anywhere", "session-secret"), "credential-file"],
      [path.join(root, "anywhere", "auth.json"), "credential-file"],
      [path.join(root, "anywhere", ".credentials.json"), "credential-file"],
      [path.join(root, "runtime", "account-pool", "260707", "state_5.sqlite"), "runtime-database"],
      [path.join(root, "runtime", "account-pool", "providers", "ark", "logs_2.sqlite-wal"), "runtime-database"],
      [path.join(pool, "data", "backend", "codex-web.sqlite"), "service-database"],
      [path.join(pool, "data", "backend", "codex-web.sqlite-wal"), "service-database"],
      [path.join(pool, "data", "reclaude", "sessions.sqlite"), "service-database"],
      [path.join(root, "home", ".ssh", "config"), "ssh-directory"],
      [path.join(root, "other", ".ssh", "known_hosts"), "ssh-directory"],
      [path.join(root, "keys", "id_rsa"), "private-key"],
      [path.join(root, "keys", "id_ed25519.pub"), "private-key"],
      [path.join(project, ".env"), "environment-file"],
      [path.join(project, ".env.production"), "environment-file"]
    ];
    for (const [file, reason] of denied) expect(protectedPathReason(file, rules), file).toBe(reason);
    for (const file of [
      path.join(project, "report.md"),
      path.join(project, "notes.sqlite"),
      path.join(pool, "data", "backend", "branch-tool-archives", "x.sqlite"),
      path.join(pool, "data", "uploads", "alice", "1", "image.png"),
      path.join(root, "runtime", "account-pool", "260707", "sessions", "rollout.jsonl"),
      path.join(project, "environment.md")
    ]) expect(protectedPathReason(file, rules), file).toBeNull();
  });

  it("refuses protected files even when files outside the project are allowed", () => {
    const secret = write(path.join(pool, "data", "auth", "session-secret"));
    const members = write(path.join(pool, "data", "auth", "member-passwords.json"));
    const database = write(path.join(pool, "data", "backend", "codex-web.sqlite"));
    const outside = write(path.join(root, "shared", "paper.pdf"));
    expect(() => read(secret)).toThrow(ProtectedPathError);
    expect(() => read(members)).toThrow(ProtectedPathError);
    expect(() => read(database)).toThrow(ProtectedPathError);
    expect(() => read(`file://${members}`)).toThrow(ProtectedPathError);
    expect(() => read(`${members}:12`)).toThrow(ProtectedPathError);
    // Existing behaviour is preserved for ordinary files outside the workspace.
    expect(read(outside).filePath).toBe(outside);
  });

  it("cannot be bypassed with ../ segments", () => {
    write(path.join(pool, "data", "auth", "member-passwords.json"));
    write(path.join(pool, "data", "backend", "codex-web.sqlite"));
    expect(() => read("../../pool/data/auth/member-passwords.json")).toThrow(ProtectedPathError);
    expect(() => read(path.join(project, "..", "..", "pool", "data", "backend", "codex-web.sqlite"))).toThrow(ProtectedPathError);
    expect(() => read("./sub/../../../pool/data/auth/member-passwords.json")).toThrow(ProtectedPathError);
  });

  it("cannot be bypassed with symbolic links to files or directories", () => {
    const secret = write(path.join(pool, "data", "auth", "session-secret"));
    write(path.join(pool, "data", "backend", "codex-web.sqlite"));
    write(path.join(root, "runtime", "account-pool", "260707", "auth.json"));
    fsSync.symlinkSync(secret, path.join(project, "innocent.txt"));
    fsSync.symlinkSync(path.join(pool, "data"), path.join(project, "data-link"));
    fsSync.symlinkSync(path.join(root, "runtime", "account-pool", "260707"), path.join(project, "runtime"));
    expect(() => read("innocent.txt")).toThrow(ProtectedPathError);
    expect(() => read(path.join(project, "data-link", "auth", "session-secret"))).toThrow(ProtectedPathError);
    expect(() => read("data-link/backend/codex-web.sqlite")).toThrow(ProtectedPathError);
    expect(() => read("runtime/auth.json")).toThrow(ProtectedPathError);
    // Within the project too: allowOutsideRoot=false does not matter for the deny list.
    expect(() => resolveProjectFilePath(project, "innocent.txt", { allowedRoot: root, allowOutsideRoot: false, protectedRules: rules })).toThrow(ProtectedPathError);
    // A link named like a secret is refused by its own name.
    const harmless = write(path.join(project, "readme.txt"));
    fsSync.symlinkSync(harmless, path.join(project, "auth.json"));
    expect(() => read("auth.json")).toThrow(ProtectedPathError);
  });

  it("answers protected paths the same whether they exist or not", () => {
    expect(() => read(path.join(pool, "data", "auth", "missing.json"))).toThrow(ProtectedPathError);
  });

  it("lets the server create an upload target with any sanitized name", () => {
    expect(read(path.join(project, "uploads", ".env"), { mustExist: false, purpose: "create" }).filePath)
      .toBe(path.join(project, "uploads", ".env"));
  });

  it("uses the deployment layout by default, including /proc", () => {
    expect(protectedPathReason("/proc/self/environ")).toBe("protected-directory");
    expect(protectedPathReason(path.join(os.homedir(), ".ssh", "id_ed25519"))).not.toBeNull();
  });
});

describe("upload ownership", () => {
  let root: string;
  let uploads: string;
  let link: string;
  let project: string;
  beforeEach(() => {
    root = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "upload-owner-")));
    uploads = path.join(root, "data", "uploads");
    link = path.join(root, "uploads-link");
    project = path.join(root, "project");
    for (const [owner, file] of [["alice", "a.png"], ["bob", "b.png"], ["wuming", "w.png"]]) {
      fsSync.mkdirSync(path.join(uploads, owner, "20261201_000000_000"), { recursive: true });
      fsSync.writeFileSync(path.join(uploads, owner, "20261201_000000_000", file), owner);
    }
    fsSync.writeFileSync(path.join(uploads, "NOTE.txt"), "root");
    fsSync.mkdirSync(project, { recursive: true });
    fsSync.symlinkSync(uploads, link);
  });
  afterEach(() => { fsSync.rmSync(root, { recursive: true, force: true }); });
  const restriction = (owner: string): UploadOwnerRestriction => ({ owner, roots: [link], sharedFolders: ["wuming"] });
  const open = (input: string, owner?: string) => resolveProjectFilePath(project, input, {
    allowOutsideRoot: true, allowLegacyUploadRoots: [link], uploadOwner: owner ? restriction(owner) : undefined
  });

  it("limits members to their own upload folder, through the symlinked root or the real one", () => {
    expect(open(path.join(link, "alice", "20261201_000000_000", "a.png"), "alice").filePath)
      .toBe(path.join(uploads, "alice", "20261201_000000_000", "a.png"));
    expect(() => open(path.join(link, "bob", "20261201_000000_000", "b.png"), "alice")).toThrow(UploadOwnerError);
    expect(() => open(path.join(uploads, "bob", "20261201_000000_000", "b.png"), "alice")).toThrow(UploadOwnerError);
    expect(() => open(path.join(link, "alice", "..", "bob", "20261201_000000_000", "b.png"), "alice")).toThrow(UploadOwnerError);
    expect(() => open(path.join(link, "NOTE.txt"), "alice")).toThrow(UploadOwnerError);
    expect(open(path.join(link, "wuming", "20261201_000000_000", "w.png"), "alice").filePath).toContain("wuming");
    // A link planted in the member's own folder cannot point at another member's upload.
    fsSync.symlinkSync(path.join(uploads, "bob", "20261201_000000_000", "b.png"), path.join(uploads, "alice", "20261201_000000_000", "b-link.png"));
    expect(() => open(path.join(link, "alice", "20261201_000000_000", "b-link.png"), "alice")).toThrow(UploadOwnerError);
    // Administrators (no restriction) keep the previous behaviour.
    expect(open(path.join(link, "bob", "20261201_000000_000", "b.png")).filePath).toContain(path.join("bob", "20261201_000000_000"));
  });

  it("never recovers a missing upload from another member's folder", () => {
    expect(() => open(path.join(uploads, "bob", "old", "b.png"), "alice")).toThrow("File does not exist.");
    expect(open(path.join(uploads, "alice", "old", "a.png"), "alice").filePath).toBe(path.join(uploads, "alice", "20261201_000000_000", "a.png"));
  });
});
