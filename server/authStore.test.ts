import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthStoreError, authenticatedUserFromHeaders, changeUserPassword, createSessionCookie, deletedWebUserIds,
  isDeletedWebUser, verifyCredentials, webUserDisplayNames, writeFileAtomic
} from "./auth.js";
import { serverConfig } from "./config.js";

const saved = { authUsersFile: serverConfig.authUsersFile, authMode: serverConfig.authMode, defaultAuthPassword: serverConfig.defaultAuthPassword };
let dir: string;
let usersFile: string;
const stored = (password: string) => { const salt = "fixture-only"; return { salt, hash: scryptSync(password, salt, 64).toString("hex"), createdAt: "c", updatedAt: "u" }; };
const validStore = () => JSON.stringify({ users: { alice: stored("pw"), bob: stored("pw2") } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-store-"));
  usersFile = path.join(dir, "member-passwords.json");
  serverConfig.authUsersFile = usersFile;
  serverConfig.authMode = "member";
  serverConfig.defaultAuthPassword = "ls";
  vi.stubEnv("CODEX_WEB_SESSION_SECRET", "auth-store-test-only");
  fs.writeFileSync(usersFile, validStore(), { mode: 0o600 });
});
afterEach(() => {
  Object.assign(serverConfig, saved);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("member store reads", () => {
  it("treats only a missing file as an empty store", () => {
    fs.rmSync(usersFile);
    expect(verifyCredentials("alice", "pw")).toBe(false);
    expect([...webUserDisplayNames().keys()]).toEqual([]);
    expect(isDeletedWebUser("alice")).toBe(false);
  });

  for (const [label, damage] of [
    ["truncated JSON", () => fs.writeFileSync(usersFile, validStore().slice(0, 40))],
    ["an empty file", () => fs.writeFileSync(usersFile, "")],
    ["a JSON array", () => fs.writeFileSync(usersFile, "[]")],
    ["null", () => fs.writeFileSync(usersFile, "null")],
    ["a non-object users field", () => fs.writeFileSync(usersFile, JSON.stringify({ users: [] }))],
    ["an unreadable path", () => { fs.rmSync(usersFile); fs.mkdirSync(usersFile); }]
  ] as const) {
    it(`refuses authentication and logs once for ${label}, never treating it as empty`, () => {
      const cookie = createSessionCookie("alice").split(";")[0];
      expect(authenticatedUserFromHeaders({ cookie })).toBe("alice");
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      damage();
      expect(verifyCredentials("alice", "pw")).toBe(false);
      expect(verifyCredentials("nobody", "ls")).toBe(false);
      expect(authenticatedUserFromHeaders({ cookie })).toBeNull();
      expect(isDeletedWebUser("alice")).toBe(true);
      expect(() => deletedWebUserIds()).toThrow(AuthStoreError);
      expect(() => webUserDisplayNames()).toThrow(AuthStoreError);
      const before = fs.statSync(usersFile).isFile() ? fs.readFileSync(usersFile, "utf8") : null;
      expect(() => changeUserPassword("alice", "pw", "new-password")).toThrow(AuthStoreError);
      if (before !== null) expect(fs.readFileSync(usersFile, "utf8")).toBe(before);
      expect(fs.existsSync(`${usersFile}.bak`)).toBe(false);
      const storeLogs = logged.mock.calls.filter(([tag]) => tag === "[auth.store.unreadable]");
      expect(storeLogs).toHaveLength(1);
      // Repair is picked up on the next request without a restart.
      fs.rmSync(usersFile, { recursive: true, force: true });
      fs.writeFileSync(usersFile, validStore());
      expect(verifyCredentials("alice", "pw")).toBe(true);
      expect(authenticatedUserFromHeaders({ cookie })).toBe("alice");
    });
  }
});

describe("member store writes", () => {
  it("replaces the store atomically and keeps the previous version as .bak", () => {
    const previous = fs.readFileSync(usersFile, "utf8");
    changeUserPassword("alice", "pw", "new-password");
    expect(fs.readFileSync(`${usersFile}.bak`, "utf8")).toBe(previous);
    expect(fs.statSync(`${usersFile}.bak`).mode & 0o777).toBe(0o600);
    expect(fs.statSync(usersFile).mode & 0o777).toBe(0o600);
    const next = JSON.parse(fs.readFileSync(usersFile, "utf8"));
    expect(Object.keys(next.users).sort()).toEqual(["alice", "bob"]);
    expect(verifyCredentials("alice", "new-password")).toBe(true);
    expect(verifyCredentials("bob", "pw2")).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(["member-passwords.json", "member-passwords.json.bak"]);
  });

  it("fsyncs the new content before it replaces the store", () => {
    const order: string[] = [];
    const fsync = vi.spyOn(fs, "fsyncSync");
    const rename = vi.spyOn(fs, "renameSync");
    fsync.mockImplementation(() => { order.push("fsync"); });
    rename.mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      order.push(`rename:${path.basename(String(to))}`);
      fs.copyFileSync(from, to); fs.rmSync(from);
    }) as typeof fs.renameSync);
    writeFileAtomic(usersFile, "{\"users\":{}}\n", { backup: true });
    expect(order.indexOf("fsync")).toBeLessThan(order.indexOf("rename:member-passwords.json"));
  });

  it("leaves the previous store intact when the replace fails", () => {
    const previous = fs.readFileSync(usersFile, "utf8");
    const rename = vi.spyOn(fs, "renameSync");
    rename.mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (path.basename(String(to)) === "member-passwords.json") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      fs.copyFileSync(from, to); fs.rmSync(from);
    }) as typeof fs.renameSync);
    expect(() => changeUserPassword("alice", "pw", "new-password")).toThrow("disk full");
    expect(fs.readFileSync(usersFile, "utf8")).toBe(previous);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
