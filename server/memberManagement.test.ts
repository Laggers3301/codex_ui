import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scryptSync } from "node:crypto";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authenticatedUserFromHeaders, createSessionCookie, verifyCredentials, webUserDisplayNames } from "./auth.js";
import { serverConfig } from "./config.js";
import { memberUsernameFromName, registerMemberManagementRoutes } from "./memberManagement.js";
import { presentLeaderboard } from "./routes.js";

const prior = { authMode: serverConfig.authMode, authUsersFile: serverConfig.authUsersFile };
let root: string;
let app: ReturnType<typeof Fastify>;
const cookie = (user: string) => createSessionCookie(user).split(";", 1)[0];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "web-member-http-"));
  fs.mkdirSync(path.join(root, "data/auth"), { recursive: true });
  fs.mkdirSync(path.join(root, "data/backend"), { recursive: true });
  serverConfig.authMode = "member";
  serverConfig.authUsersFile = path.join(root, "data/auth/member-passwords.json");
  const stored = { salt: "fixture", hash: scryptSync("personal-password", "fixture", 64).toString("hex"), createdAt: "old", updatedAt: "old" };
  fs.writeFileSync(serverConfig.authUsersFile, JSON.stringify({ users: { wxr: stored }, deletedUsers: { removed: { deletedAt: "old" } } }));
  const db = new DatabaseSync(path.join(root, "data/backend/codex-web.sqlite"));
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY,name TEXT,created_at TEXT,updated_at TEXT); INSERT INTO users VALUES ('wxr','wxr','old','old'),('removed','removed','old','old'); CREATE TABLE thread_owners (thread_id TEXT,user_id TEXT);");
  db.close();
  app = Fastify();
  registerMemberManagementRoutes(app, root);
});
afterEach(async () => {
  await app.close();
  Object.assign(serverConfig, prior);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Web member creation", () => {
  it("generates one letter per character and uses surname pronunciations", () => {
    for (const [name, id] of [["王旭然", "wxr"], ["郭毅钧", "gyj"], ["张钦禹", "zqy"], ["罗鹭青", "llq"], ["蒋玉骅", "jyh"], ["单田芳", "stf"], ["欧阳明", "oym"]]) {
      expect(memberUsernameFromName(name)).toBe(id);
    }
  });

  it("permits exactly the five named login IDs and ignores claimed identities in headers", async () => {
    for (const user of ["wxr", "gyj", "zqy", "llq", "jyh"]) {
      const response = await app.inject({ method: "GET", url: "/api/member-management/suggest?name=" + encodeURIComponent("张三"), headers: { cookie: cookie(user) } });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.username).toBe("zs");
    }
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const user of ["lzc", "wm", "admin", "newuser"]) {
      for (const method of ["GET", "POST"] as const) {
        const response = await app.inject({ method, url: method === "GET" ? "/api/member-management/suggest?name=张三" : "/api/member-management/users",
          headers: { cookie: cookie(user), "x-user-id": "wxr" }, ...(method === "POST" ? { payload: { name: "张三" } } : {}) });
        expect(response.statusCode).toBe(403);
      }
    }
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
    expect((await app.inject({ method: "POST", url: "/api/member-management/users", payload: { name: "张三" } })).statusCode).toBe(401);
  });

  it("creates a usable login with ls, saves its name and creator, and refuses a second creation", async () => {
    const response = await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr") }, payload: { name: "张三" } });
    expect(response.statusCode).toBe(201);
    expect(response.json().data).toEqual({ username: "zs", displayName: "张三", initialPassword: "ls" });
    expect(verifyCredentials("zs", "ls")).toBe(true);
    expect(webUserDisplayNames().get("zs")).toBe("张三");
    const auth = JSON.parse(fs.readFileSync(serverConfig.authUsersFile, "utf8"));
    expect(auth.users.zs.createdBy).toBe("wxr");
    const db = new DatabaseSync(path.join(root, "data/backend/codex-web.sqlite"), { readOnly: true });
    expect(db.prepare("SELECT name FROM users WHERE id='zs'").get()?.name).toBe("张三");
    db.close();
    const second = await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr") }, payload: { name: "赵四", username: "zs" } });
    expect(second.statusCode).toBe(409);
    expect(JSON.parse(fs.readFileSync(serverConfig.authUsersFile, "utf8")).users.zs).toEqual(auth.users.zs);
  });

  it("never renames existing members, resets their passwords or resurrects deleted logins", async () => {
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const username of ["wxr", "removed"]) {
      const response = await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr") }, payload: { name: "张三", username } });
      expect(response.statusCode).toBe(409);
    }
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
    expect(verifyCredentials("wxr", "personal-password")).toBe(true);
  });

  it("rejects invalid input, extra privilege fields and cross-site writes without creating members", async () => {
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const payload of [{ name: "" }, { name: "Alice" }, { name: "张三", username: "../zs" }, { name: "张三", role: "admin" }]) {
      const response = await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr") }, payload });
      expect(response.statusCode).toBe(400);
    }
    expect((await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr"), "sec-fetch-site": "cross-site" }, payload: { name: "张三" } })).statusCode).toBe(403);
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
  });

  it("restricts the member list and deletion to the same five logins without leaking credentials", async () => {
    for (const user of ["wxr", "gyj", "zqy", "llq", "jyh"]) {
      const response = await app.inject({ method: "GET", url: "/api/member-management/users", headers: { cookie: cookie(user) } });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toMatch(/"(?:hash|salt)"/);
      expect(response.json().data.map((entry: { username: string }) => entry.username)).not.toContain("removed");
      const missing = await app.inject({ method: "DELETE", url: "/api/member-management/users/missing", headers: { cookie: cookie(user) }, payload: { confirmationUsername: "missing" } });
      expect(missing.statusCode).toBe(404);
    }
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const user of ["lzc", "wm", "admin"]) {
      for (const method of ["GET", "DELETE"] as const) {
        expect((await app.inject({ method, url: "/api/member-management/users" + (method === "DELETE" ? "/wxr" : ""), headers: { cookie: cookie(user), "x-codex-web-user-id": "wxr" } })).statusCode).toBe(403);
      }
    }
    expect((await app.inject({ method: "DELETE", url: "/api/member-management/users/wxr" })).statusCode).toBe(401);
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
  });

  it("revokes passwords and existing cookies, hides both cached boards and retains ownership when deleted", async () => {
    await app.inject({ method: "POST", url: "/api/member-management/users", headers: { cookie: cookie("wxr") }, payload: { name: "张三" } });
    const priorCookie = cookie("zs");
    expect(authenticatedUserFromHeaders({ cookie: priorCookie })).toBe("zs");
    const db = new DatabaseSync(path.join(root, "data/backend/codex-web.sqlite"));
    db.prepare("INSERT INTO thread_owners VALUES ('retained-thread','zs')").run();
    const scope = { totalTokens: 100, quotaUsedPercent: 40, users: [{ userId: "zs", totalTokens: 60, quotaPercent: 24, models: [] }, { userId: "wxr", totalTokens: 40, quotaPercent: 16, models: [] }] };
    const board = { quotaAccountCount: 4, currentCycle: scope, lifetime: scope } as never;
    const response = await app.inject({ method: "DELETE", url: "/api/member-management/users/zs", headers: { cookie: cookie("wxr") }, payload: { confirmationUsername: "zs" } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ username: "zs", deleted: true, historyPreserved: true });
    expect(response.body).not.toContain("backupPath");
    expect(verifyCredentials("zs", "ls")).toBe(false);
    expect(authenticatedUserFromHeaders({ cookie: priorCookie })).toBeNull();
    const boardAfter = presentLeaderboard(board);
    expect(boardAfter.currentCycle.users.map(user => user.userId)).toEqual(["wxr"]);
    expect(boardAfter.lifetime.users.map(user => user.userId)).toEqual(["wxr"]);
    expect(boardAfter.currentCycle.totalTokens).toBe(100);
    expect(boardAfter.currentCycle.quotaUsedPercent).toBe(40);
    expect(db.prepare("SELECT user_id FROM thread_owners WHERE thread_id='retained-thread'").get()?.user_id).toBe("zs");
    expect(db.prepare("SELECT id FROM users WHERE id='zs'").get()?.id).toBe("zs");
    db.close();
    expect(JSON.parse(fs.readFileSync(serverConfig.authUsersFile, "utf8")).deletedUsers.zs.deletedBy).toBe("wxr");
    const listed = await app.inject({ method: "GET", url: "/api/member-management/users", headers: { cookie: cookie("wxr") } });
    expect(listed.json().data.some((entry: { username: string }) => entry.username === "zs")).toBe(false);
    expect((await app.inject({ method: "DELETE", url: "/api/member-management/users/zs", headers: { cookie: cookie("wxr") }, payload: { confirmationUsername: "zs" } })).statusCode).toBe(200);
  });

  it("protects the current login and admin and refuses cross-site deletions", async () => {
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const username of ["wxr", "admin"]) {
      expect((await app.inject({ method: "DELETE", url: `/api/member-management/users/${username}`, headers: { cookie: cookie("wxr") } })).statusCode).toBe(409);
    }
    expect((await app.inject({ method: "DELETE", url: "/api/member-management/users/removed", headers: { cookie: cookie("wxr"), "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
  });

  it("requires an exact typed confirmation even for an authorized manager", async () => {
    const before = fs.readFileSync(serverConfig.authUsersFile, "utf8");
    for (const payload of [undefined, {}, { confirmationUsername: "wrong" }, { confirmationUsername: "wxr " }, { confirmationUsername: "WXr" }]) {
      const result = await app.inject({ method: "DELETE", url: "/api/member-management/users/removed", headers: { cookie: cookie("gyj") }, ...(payload ? { payload } : {}) });
      expect(result.statusCode).toBe(400);
    }
    expect(fs.readFileSync(serverConfig.authUsersFile, "utf8")).toBe(before);
  });
});
