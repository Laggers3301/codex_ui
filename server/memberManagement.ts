import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { pinyin } from "pinyin-pro";
import { z } from "zod";
import { authenticatedUserFromHeaders } from "./auth.js";
import { canCreateWebMember } from "../shared/memberManagement.js";
import { memberRealName } from "../shared/memberDirectory.js";

const chineseName = z.string().trim().min(1).max(40).regex(/^\p{Script=Han}+(?:[·•]\p{Script=Han}+)*$/u, "请输入中文姓名");
const usernameSchema = z.string().trim().regex(/^[a-z][a-z0-9._-]{0,63}$/, "账号须以小写字母开头，可包含数字、点、下划线和短横线");
const createSchema = z.object({ name: chineseName, username: usernameSchema.optional() }).strict();
const provisionerUrl = new URL("../maintenance/create-local-member.mjs", import.meta.url).href;
const removerUrl = new URL("../maintenance/delete-local-member.mjs", import.meta.url).href;
const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

export function memberUsernameFromName(name: string): string {
  const clean = chineseName.parse(name);
  const username = pinyin(clean, { pattern: "first", toneType: "none", type: "array", surname: "head", nonZh: "removed" }).join("").toLowerCase();
  if (!/^[a-z]+$/.test(username)) throw new Error("暂无法识别该姓名的拼音，请手动填写登录账号。");
  return username;
}

function creator(request: FastifyRequest, reply: FastifyReply): string | null {
  const user = authenticatedUserFromHeaders(request.headers);
  if (!user || user === "auth-disabled") { reply.code(401).send({ error: "请先登录。" }); return null; }
  if (!canCreateWebMember(user)) { reply.code(403).send({ error: "当前账号没有管理用户的权限。" }); return null; }
  return user;
}

export function registerMemberManagementRoutes(app: FastifyInstance, root = defaultRoot): void {
  app.get("/api/member-management/users", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = creator(request, reply);
    if (!user) return;
    try {
      const auth = JSON.parse(fs.readFileSync(path.join(root, "data/auth/member-passwords.json"), "utf8"));
      const data = Object.entries(auth.users as Record<string, { displayName?: string }>).filter(([id]) => !Object.hasOwn(auth.deletedUsers ?? {}, id)).map(([username, profile]) => ({
        username, displayName: profile.displayName?.trim() || memberRealName(username), canDelete: username !== user && username !== "admin"
      })).sort((a, b) => (a.displayName ?? a.username).localeCompare(b.displayName ?? b.username, "zh-CN"));
      return { data };
    } catch (error) {
      request.log.error({ err: error }, "member list failed");
      return reply.code(500).send({ error: "暂时无法读取用户列表。" });
    }
  });

  app.delete<{ Params: { username: string } }>("/api/member-management/users/:username", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = creator(request, reply);
    if (!user) return;
    if (request.headers["sec-fetch-site"] === "cross-site") return reply.code(403).send({ error: "请从当前网页删除用户。" });
    const username = request.params.username;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username)) return reply.code(400).send({ error: "登录账号格式不正确。" });
    if (username === user || username === "admin") return reply.code(409).send({ error: "不能删除当前登录账号或系统管理员。" });
    const confirmation = z.object({ confirmationUsername: z.literal(username) }).strict().safeParse(request.body);
    if (!confirmation.success) return reply.code(400).send({ error: "请输入与待删除用户完全一致的登录账号以确认删除。" });
    try {
      const { deleteLocalMember } = await import(removerUrl);
      deleteLocalMember(username, root, { deletedBy: user });
      return { data: { username, deleted: true, historyPreserved: true } };
    } catch (error) {
      if ((error as { code?: string }).code === "member_not_found") return reply.code(404).send({ error: "该用户不存在。" });
      request.log.error({ err: error }, "member deletion failed");
      return reply.code(500).send({ error: "删除未完成，请刷新用户列表后重试。" });
    }
  });

  app.get<{ Querystring: { name?: string } }>("/api/member-management/suggest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!creator(request, reply)) return;
    try { return { data: { username: memberUsernameFromName(request.query.name ?? "") } }; }
    catch (error) { return reply.code(400).send({ error: error instanceof z.ZodError ? "请输入中文姓名。" : (error as Error).message }); }
  });

  app.post("/api/member-management/users", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = creator(request, reply);
    if (!user) return;
    if (request.headers["sec-fetch-site"] === "cross-site") return reply.code(403).send({ error: "请从当前网页创建用户。" });
    const input = createSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: input.error.issues[0]?.message ?? "姓名或账号格式不正确。" });
    let username: string;
    try { username = input.data.username ?? memberUsernameFromName(input.data.name); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
    try {
      // Use the same transaction and revocation checks as the local command.
      // Strict creation prevents an occupied abbreviation from becoming a rename.
      const { createLocalMember } = await import(provisionerUrl);
      createLocalMember(username, "ls", input.data.name, root, { createOnly: true, createdBy: user });
      return reply.code(201).send({ data: { username, displayName: input.data.name, initialPassword: "ls" } });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "member_exists" || code === "member_deleted") return reply.code(409).send({ error: "该登录账号已被使用或已停用，请调整账号后重试。" });
      request.log.error({ err: error }, "member creation failed");
      return reply.code(500).send({ error: "用户创建未完成，请稍后重试。" });
    }
  });
}
