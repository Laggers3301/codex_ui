import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { serverConfig } from "./config.js";

// Cookies are scoped by host, not port.  This isolated pool can be opened
// alongside the 4574 instance, so it must not reuse that instance's cookie.
const configuredSessionCookieName = process.env.CODEX_WEB_SESSION_COOKIE_NAME?.trim();
export const sessionCookieName = configuredSessionCookieName && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(configuredSessionCookieName)
  ? configuredSessionCookieName
  : "codex_remote_session_4575";
// Browser implementations may cap very long cookies, so we use a long-lived
// persistent cookie and refresh it on every authenticated request.
export const sessionMaxAgeSeconds = Number(process.env.CODEX_WEB_SESSION_MAX_AGE_SECONDS ?? 400 * 24 * 60 * 60);

type HeaderValue = string | string[] | undefined;
type HeadersLike = { cookie?: HeaderValue; authorization?: HeaderValue };

type StoredUser = {
  displayName?: string;
  salt: string;
  hash: string;
  createdAt: string;
  updatedAt: string;
};

type UserDb = {
  users: Record<string, StoredUser>;
  deletedUsers?: Record<string, { deletedAt: string }>;
};

function firstHeader(value: HeaderValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function usersFilePath(): string {
  return path.resolve(serverConfig.authUsersFile || path.join(serverConfig.dataDir, "auth-users.json"));
}

function authDir(): string {
  return path.dirname(usersFilePath());
}

function ensureAuthDir(): void {
  fs.mkdirSync(authDir(), { recursive: true, mode: 0o700 });
}

// Auth runs on every request (several times per request). Re-reading the same two small
// files from disk each time was pure synchronous I/O on the event loop. The raw text is cached
// per file keyed by mtime+size+inode, so any rewrite - including the local deletion/
// provisioning commands and atomic rename-replace - is picked up on the very next call.
// Only the text is cached; callers still parse their own copy and can never share an object.
const fileTextCache = new Map<string, { key: string; text: string }>();
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
/** null only when the file does not exist; any other read failure is thrown. */
function readTextCached(filePath: string): string | null {
  let info: fs.Stats;
  try { info = fs.statSync(filePath); } catch (error) {
    fileTextCache.delete(filePath);
    if (isMissing(error)) return null;
    throw error;
  }
  const key = `${info.mtimeMs}:${info.size}:${info.ino}`;
  const hit = fileTextCache.get(filePath);
  if (hit?.key === key) return hit.text;
  let text: string;
  try { text = fs.readFileSync(filePath, "utf8"); } catch (error) {
    fileTextCache.delete(filePath);
    if (isMissing(error)) return null;
    throw error;
  }
  fileTextCache.set(filePath, { key, text });
  return text;
}

/** The member store exists but cannot be read or parsed. Never treated as an empty store. */
export class AuthStoreError extends Error {
  constructor(readonly detail: string) {
    super("成员库暂时无法读取，已拒绝登录与鉴权。请管理员检查成员库文件（可从同目录 .bak 恢复）。");
    this.name = "AuthStoreError";
  }
}

// One log line per distinct failure (and again after recovery), not one per request.
let lastAuthStoreFailure = "";
function reportAuthStoreFailure(error: AuthStoreError): void {
  if (error.detail === lastAuthStoreFailure) return;
  lastAuthStoreFailure = error.detail;
  console.error("[auth.store.unreadable]", JSON.stringify({ file: usersFilePath(), detail: error.detail }));
}

function sessionSecret(): string {
  if (process.env.CODEX_WEB_SESSION_SECRET) {
    return process.env.CODEX_WEB_SESSION_SECRET;
  }
  const filePath = path.join(authDir(), "session-secret");
  const cached = readTextCached(filePath);
  if (cached !== null) return cached.trim();
  ensureAuthDir();
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  }
  return fs.readFileSync(filePath, "utf8").trim();
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Only a missing file is an empty store (first start). A store that exists but
 * cannot be read or parsed throws AuthStoreError: treating it as empty would
 * deny every member and the next password change would overwrite the whole
 * store with a single entry.
 */
function loadUsers(): UserDb {
  let text: string | null;
  try {
    text = readTextCached(usersFilePath());
  } catch (error) {
    const failure = new AuthStoreError(`read failed: ${(error as NodeJS.ErrnoException)?.code ?? String(error)}`);
    reportAuthStoreFailure(failure);
    throw failure;
  }
  if (text === null) {
    lastAuthStoreFailure = "";
    return { users: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const failure = new AuthStoreError(`invalid JSON (${text.length} bytes): ${error instanceof Error ? error.message : String(error)}`);
    reportAuthStoreFailure(failure);
    throw failure;
  }
  if (!isPlainObject(parsed) || (parsed.users !== undefined && !isPlainObject(parsed.users))
    || (parsed.deletedUsers !== undefined && !isPlainObject(parsed.deletedUsers))) {
    const failure = new AuthStoreError("unexpected structure");
    reportAuthStoreFailure(failure);
    throw failure;
  }
  lastAuthStoreFailure = "";
  return { ...(parsed as UserDb), users: (parsed.users ?? {}) as UserDb["users"] };
}

/** Read on use so the local deletion command takes effect without a restart. Throws AuthStoreError. */
export function deletedWebUserIds(): ReadonlySet<string> {
  return new Set(Object.keys(loadUsers().deletedUsers ?? {}));
}

/** Fails closed: when the member store is unreadable every user is treated as revoked. */
export function isDeletedWebUser(userId: string): boolean {
  try {
    return deletedWebUserIds().has(userId);
  } catch (error) {
    if (error instanceof AuthStoreError) return true;
    throw error;
  }
}

/** Local provisioning names are read on use, including for cached leaderboards. */
export function webUserDisplayNames(): ReadonlyMap<string, string> {
  const db = loadUsers();
  return new Map(Object.entries(db.users).flatMap(([id, user]) => {
    const name = typeof user?.displayName === "string" ? user.displayName.trim() : "";
    return name && !Object.hasOwn(db.deletedUsers ?? {}, id) ? [[id, name] as const] : [];
  }));
}

/**
 * Crash-safe replace: the previous store is copied to <file>.bak, the new one is
 * written to a temporary file in the same directory, fsynced, renamed over the
 * original, and the directory entry is fsynced. A reader sees the old or the
 * new store, never a truncated one.
 */
export function writeFileAtomic(filePath: string, content: string, options: { backup?: boolean; mode?: number } = {}): void {
  const mode = options.mode ?? 0o600;
  const directory = path.dirname(filePath);
  if (options.backup && fs.existsSync(filePath)) {
    const backupPath = `${filePath}.bak`;
    const backupTemporary = `${backupPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.copyFileSync(filePath, backupTemporary);
      fs.chmodSync(backupTemporary, mode);
      fs.renameSync(backupTemporary, backupPath);
    } finally {
      fs.rmSync(backupTemporary, { force: true });
    }
  }
  const temporary = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", mode);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, filePath);
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  try {
    const directoryFd = fs.openSync(directory, "r");
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  } catch { /* Directory fsync is best effort (unsupported on some filesystems). */ }
}

function saveUsers(db: UserDb): void {
  ensureAuthDir();
  writeFileAtomic(usersFilePath(), `${JSON.stringify(db, null, 2)}\n`, { backup: true, mode: 0o600 });
}

function passwordHash(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString("hex");
}

function verifyStoredPassword(user: StoredUser, password: string): boolean {
  return safeEqual(user.hash, passwordHash(password, user.salt));
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) {
      continue;
    }
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

function sign(payload: string): string {
  return createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
}

function cookieAttributes(maxAgeSeconds: number): string {
  return `HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function authEnabled(): boolean {
  return serverConfig.authMode !== "off";
}

export function verifyCredentials(username: string, password: string): boolean {
  const cleanUsername = username.trim();
  if (!cleanUsername || !password) {
    return false;
  }

  let db: UserDb;
  try {
    db = loadUsers();
  } catch (error) {
    // Already logged by loadUsers; an unreadable store denies every login,
    // including the legacy administrator fallback.
    if (error instanceof AuthStoreError) return false;
    throw error;
  }
  if (Object.hasOwn(db.deletedUsers ?? {}, cleanUsername)) return false;
  const stored = db.users[cleanUsername];
  if (stored) {
    return verifyStoredPassword(stored, password);
  }

  // Legacy admin fallback, if configured.
  if (serverConfig.authUser && serverConfig.authPassword && safeEqual(cleanUsername, serverConfig.authUser)) {
    return safeEqual(password, serverConfig.authPassword) || safeEqual(password, serverConfig.defaultAuthPassword);
  }

  // In member mode, users may still log in with their initial shared password
  // until they set a personal password.  When an explicit member database is
  // configured, absence from that database means the username is not allowed;
  // accepting every unknown name with the shared password would bypass the
  // per-user access boundary entirely.
  if (serverConfig.authMode === "member") {
    return !serverConfig.authUsersFile && safeEqual(password, serverConfig.defaultAuthPassword);
  }

  return safeEqual(password, serverConfig.defaultAuthPassword);
}

export function createSessionCookie(username: string): string {
  const expiresAt = Date.now() + sessionMaxAgeSeconds * 1000;
  const payload = base64UrlEncode(JSON.stringify({ u: username.trim(), exp: expiresAt }));
  const token = `${payload}.${sign(payload)}`;
  return `${sessionCookieName}=${token}; ${cookieAttributes(sessionMaxAgeSeconds)}`;
}

export function clearSessionCookie(): string {
  return `${sessionCookieName}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

export function authenticatedUserFromHeaders(headers: HeadersLike): string | null {
  if (!authEnabled()) {
    return "auth-disabled";
  }
  const cookies = parseCookies(firstHeader(headers.cookie));
  const token = cookies[sessionCookieName];
  if (!token) {
    return null;
  }
  const dot = token.lastIndexOf(".");
  if (dot < 0) {
    return null;
  }
  const payload = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(signature, sign(payload))) {
    return null;
  }
  try {
    const data = JSON.parse(base64UrlDecode(payload)) as { u?: unknown; exp?: unknown };
    if (typeof data.u !== "string" || typeof data.exp !== "number") {
      return null;
    }
    if (Date.now() > data.exp) {
      return null;
    }
    if (isDeletedWebUser(data.u)) return null;
    return data.u;
  } catch {
    return null;
  }
}

export function isRequestAuthorized(headers: HeadersLike): boolean {
  return !authEnabled() || authenticatedUserFromHeaders(headers) !== null;
}

export function changeUserPassword(username: string, currentPassword: string, nextPassword: string): void {
  const cleanUsername = username.trim();
  if (!cleanUsername) {
    throw new Error("用户名不能为空。");
  }
  // Surface an unreadable store as such instead of "wrong password"; never write over it.
  loadUsers();
  if (!verifyCredentials(cleanUsername, currentPassword)) {
    throw new Error("当前密码不正确。");
  }
  if (nextPassword.length < 2) {
    throw new Error("新密码太短。");
  }
  if (nextPassword === serverConfig.defaultAuthPassword) {
    throw new Error("新密码不能继续使用初始密码。");
  }

  const db = loadUsers();
  const now = new Date().toISOString();
  const salt = randomBytes(16).toString("hex");
  db.users[cleanUsername] = {
    ...db.users[cleanUsername],
    salt,
    hash: passwordHash(nextPassword, salt),
    createdAt: db.users[cleanUsername]?.createdAt ?? now,
    updatedAt: now
  };
  saveUsers(db);
}
