import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The handoff route streams a tar.gz from `ssh <source> export-user-sessions.sh`,
// lists and extracts it with the real GNU tar, then imports it. Only ssh is
// replaced: the fake child streams whatever archive the test prepared.
const ssh = vi.hoisted(() => ({
  calls: [] as string[][],
  killed: [] as string[],
  reply: { chunks: [] as Buffer[], code: 0 as number | null, stderr: "" }
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const spawn = ((command: string, args: readonly string[] = [], options: object = {}) => {
    if (command !== "ssh") return actual.spawn(command, args, options);
    ssh.calls.push([...args]);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: (signal?: string) => { ssh.killed.push(String(signal)); return true; }
    });
    const { chunks, code, stderr } = ssh.reply;
    setImmediate(() => {
      child.stderr.end(stderr);
      child.stdout.once("end", () => setImmediate(() => child.emit("close", code)));
      for (const chunk of chunks) child.stdout.write(chunk);
      child.stdout.end();
    });
    return child;
  }) as unknown as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});

type TarEntry = { name: string; type?: "file" | "dir" | "symlink" | "hardlink"; body?: string; linkname?: string };

/** Minimal ustar writer so tests can build archives GNU tar itself would refuse to create. */
function tarGz(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? "file";
    const body = type === "file" ? Buffer.from(entry.body ?? "") : Buffer.alloc(0);
    const header = Buffer.alloc(512);
    const put = (value: string, offset: number, length: number) => {
      if (Buffer.byteLength(value) > length) throw new Error(`tar field too long: ${value}`);
      header.write(value, offset, length, "utf8");
    };
    const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
    put(entry.name, 0, 100);
    put(octal(type === "dir" ? 0o755 : 0o644, 8), 100, 8);
    put(octal(0, 8), 108, 8);
    put(octal(0, 8), 116, 8);
    put(octal(body.length, 12), 124, 12);
    put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
    header.fill(0x20, 148, 156);
    put({ file: "0", hardlink: "1", symlink: "2", dir: "5" }[type], 156, 1);
    put(entry.linkname ?? "", 157, 100);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const threadId = "00000000-0000-4000-8000-000000000001";
const relative = `2026/12/05/rollout-2026-12-05T00-00-00-${threadId}.jsonl`;
const manifest = (sessionRelativePath = relative) => JSON.stringify({
  format: "codex-web-user-handoff", version: 1, exportedAt: "2026-12-05T00:00:00.000Z", sourceLabel: "Lab",
  userId: "alice", sourceOwnedThreadCount: 1, sessions: [{ threadId, sessionRelativePath, bytes: 6 }], skippedThreadIds: []
});
const source = { sourceHost: "source.test", sourceUser: "ls", sourceAppDir: "/srv/app", sourceLabel: "Lab" };

let temporary: string;
let app: ReturnType<typeof Fastify>;
let store: { close(): void; getThreadOwner(id: string): { userId: string } | null };
let cookie: string;

function listFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

async function handoff(archive: Buffer | Buffer[], body: Record<string, unknown> = source, exit: { code?: number; stderr?: string } = {}) {
  ssh.reply = { chunks: Array.isArray(archive) ? archive : [archive], code: exit.code ?? 0, stderr: exit.stderr ?? "" };
  const response = await app.inject({ method: "POST", url: "/api/handoff/from-source", headers: { cookie }, payload: body });
  return { status: response.statusCode, body: response.json() as { error?: string; data?: { importedThreadIds?: string[] } } };
}

const targetSessions = () => path.join(temporary, "target-home", "sessions");
const leftoverWorkDirs = () => fs.existsSync(path.join(temporary, "data", "handoffs")) ? fs.readdirSync(path.join(temporary, "data", "handoffs")) : [];

beforeEach(async () => {
  ssh.calls.length = 0;
  ssh.killed.length = 0;
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-route-"));
  vi.stubEnv("CODEX_WEB_DATA_DIR", path.join(temporary, "data"));
  vi.stubEnv("CODEX_WEB_PROJECT_ROOT", path.join(temporary, "projects"));
  vi.stubEnv("CODEX_WEB_HANDOFF_TARGET_CODEX_HOME", path.join(temporary, "target-home"));
  vi.stubEnv("CODEX_WEB_HANDOFF_TARGET_ACCOUNT_ID", "");
  vi.stubEnv("CODEX_WEB_HANDOFF_MAX_BYTES", String(16 * 1024));
  vi.stubEnv("CODEX_WEB_TRACKED_QUOTA_ENFORCE", "false");
  vi.stubEnv("CODEX_WEB_AUTH_MODE", "member");
  vi.resetModules();
  const [{ registerRoutes }, { createSessionCookie }, { ProjectStore }] = await Promise.all([
    import("./routes.js"), import("./auth.js"), import("./db.js")
  ]);
  const projectStore = new ProjectStore(path.join(temporary, "store.sqlite"));
  store = projectStore;
  app = Fastify();
  registerRoutes(app, { getPendingServerRequests: () => [], request: async () => ({}) } as never, projectStore, { backgroundIndexing: false });
  cookie = createSessionCookie("alice").split(";")[0];
});

afterEach(async () => {
  await app.close();
  store.close();
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(temporary, { recursive: true, force: true });
});

/**
 * ssh hands its last argument to the remote login shell. Run that string with a
 * local sh against a stand-in export script that only prints what it received.
 * Test payloads must stay harmless (echo only): a quoting bug executes them here.
 */
function runRemoteCommand(appDir: string, command: string): string {
  const script = path.join(appDir, "scripts", "export-user-sessions.sh");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '#!/bin/sh\nprintf "%s\\n" "$CODEX_WEB_INSTANCE_LABEL" "$@"\n', { mode: 0o755 });
  return execFileSync("sh", ["-c", command], { encoding: "utf8", cwd: temporary, env: { PATH: "/usr/bin:/bin" } });
}

describe("POST /api/handoff/from-source", () => {
  it("imports a well-formed archive and runs the configured export script over ssh", async () => {
    const appDir = path.join(temporary, "source app");
    const result = await handoff(tarGz([
      { name: "manifest.json", body: manifest() },
      { name: "sessions/", type: "dir" },
      { name: `sessions/${relative}`, body: '{"a":1}\n' }
    ]), { ...source, sourceAppDir: appDir, sourceLabel: "Lab $HOME `id`" });
    expect(result.status).toBe(200);
    expect(result.body.data?.importedThreadIds).toEqual([threadId]);
    expect(fs.readFileSync(path.join(targetSessions(), relative), "utf8")).toBe('{"a":1}\n');
    expect(fs.statSync(path.join(targetSessions(), relative)).mode & 0o777).toBe(0o600);
    expect(store.getThreadOwner(threadId)?.userId).toBe("alice");
    expect(leftoverWorkDirs()).toEqual([]);

    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0].slice(0, -1)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "ls@source.test"]);
    expect(runRemoteCommand(appDir, ssh.calls[0].at(-1)!)).toBe("Lab $HOME `id`\nalice\n");
  });

  // 已知问题（安全）：routes.ts 的 shellQuote 写成了模板字符串 `'\''`，其中 \' 只是转义的单引号，
  // 实际替换成 "'''"，单引号没有被转义。请求体里的 sourceLabel / sourceAppDir 一旦含单引号，
  // 就能在 SSH 源端注入任意命令；同一个 shellQuote 也用于本地发送的 mkdir/rm/scp 目标路径。
  // 修复（替换串改为 "'\\''"）后把 it.fails 改回 it。
  it("quotes single quotes in the source label and app directory for the remote shell", async () => {
    const appDir = path.join(temporary, "it's app");
    const label = "Lab'; echo INJECTED; echo '";
    await handoff(tarGz([{ name: "manifest.json", body: manifest() }]), { ...source, sourceAppDir: appDir, sourceLabel: label });
    expect(ssh.calls).toHaveLength(1);
    expect(runRemoteCommand(appDir, ssh.calls[0].at(-1)!)).toBe(`${label}\nalice\n`);
  });

  it.each<[string, TarEntry[]]>([
    ["a parent-directory member", [{ name: "manifest.json", body: manifest() }, { name: "../escape.jsonl", body: "x" }]],
    ["a nested parent-directory member", [{ name: "manifest.json", body: manifest() }, { name: "sessions/../../escape.jsonl", body: "x" }]],
    ["an absolute member", [{ name: "manifest.json", body: manifest() }, { name: "/escape-handoff-test.jsonl", body: "x" }]],
    ["a member outside manifest.json and sessions/", [{ name: "manifest.json", body: manifest() }, { name: "notes.txt", body: "x" }]],
    ["no manifest", [{ name: `sessions/${relative}`, body: "x" }]]
  ])("rejects %s before extracting anything", async (_label, entries) => {
    const result = await handoff(tarGz(entries));
    expect(result.status).toBe(500);
    expect(result.body.error).toContain("不安全的迁移包");
    expect(fs.existsSync(path.join(temporary, "escape.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(temporary, "data", "escape.jsonl"))).toBe(false);
    expect(fs.existsSync("/escape-handoff-test.jsonl")).toBe(false);
    expect(listFiles(targetSessions())).toEqual([]);
    expect(leftoverWorkDirs()).toEqual([]);
  });

  it("does not import a session member that is a symlink to a host file", async () => {
    const secret = path.join(temporary, "secret.jsonl");
    fs.writeFileSync(secret, "host secret\n");
    const result = await handoff(tarGz([
      { name: "manifest.json", body: manifest() },
      { name: `sessions/${relative}`, type: "symlink", linkname: secret }
    ]));
    expect(result.status).toBe(500);
    expect(result.body.error).toContain(`迁移包缺少会话文件：${threadId}`);
    expect(listFiles(targetSessions())).toEqual([]);
    expect(fs.readFileSync(secret, "utf8")).toBe("host secret\n");
  });

  it.each([
    ["absolute", (outside: string) => outside],
    // extracted/sessions -> extracted -> from-handoff-* -> handoffs -> data -> temporary
    ["relative", () => "../../../../../outside"]
  ])("does not write through an %s directory symlink planted by the archive", async (_kind, target) => {
    const outside = path.join(temporary, "outside");
    fs.mkdirSync(outside);
    const result = await handoff(tarGz([
      { name: "manifest.json", body: manifest("2026/rollout.jsonl") },
      { name: "sessions/2026", type: "symlink", linkname: target(outside) },
      { name: "sessions/2026/rollout.jsonl", body: "planted\n" }
    ]));
    expect(result.status).not.toBe(200);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(listFiles(targetSessions())).toEqual([]);
    expect(leftoverWorkDirs()).toEqual([]);
  });

  it("does not turn a hard-link member into a copy of a host file", async () => {
    const secret = path.join(temporary, "secret.jsonl");
    fs.writeFileSync(secret, "host secret\n");
    for (const linkname of [secret, "../../secret.jsonl"]) {
      const result = await handoff(tarGz([
        { name: "manifest.json", body: manifest() },
        { name: `sessions/${relative}`, type: "hardlink", linkname }
      ]));
      expect(result.status).not.toBe(200);
      expect(listFiles(targetSessions())).toEqual([]);
    }
    expect(fs.statSync(secret).nlink).toBe(1);
  });

  it("stops the transfer and the ssh child once the archive exceeds the configured limit", async () => {
    const chunk = Buffer.alloc(6 * 1024, 7);
    const result = await handoff([chunk, chunk, chunk]);
    expect(result.status).toBe(500);
    expect(result.body.error).toContain("迁移包超过限制");
    expect(ssh.killed).toEqual(["SIGTERM"]);
    expect(leftoverWorkDirs()).toEqual([]);
  });

  it("reports a failed remote export as 502 with the ssh error and cleans up", async () => {
    const result = await handoff([], source, { code: 255, stderr: "Permission denied (publickey).\n" });
    expect(result.status).toBe(502);
    expect(result.body.error).toBe("会话导出失败：Permission denied (publickey).");
    expect(leftoverWorkDirs()).toEqual([]);
  });

  it.each<[Record<string, string>, string]>([
    [{ sourceHost: "-oProxyCommand=touch /tmp/pwned" }, "迁移 SSH 配置无效。"],
    [{ sourceHost: "source.test extra" }, "迁移 SSH 配置无效。"],
    [{ sourceUser: "-lroot" }, "迁移 SSH 配置无效。"],
    [{ sourceUser: "root@elsewhere" }, "迁移 SSH 配置无效。"],
    [{ sourceUser: "" }, "迁移 SSH 配置无效。"],
    [{ sourceAppDir: "relative/app" }, "迁移应用目录无效。"]
  ])("rejects source settings %o without starting ssh", async (patch, message) => {
    const result = await handoff(tarGz([{ name: "manifest.json", body: manifest() }]), { ...source, ...patch });
    expect(result.status).toBe(500);
    expect(result.body.error).toBe(message);
    expect(ssh.calls).toEqual([]);
  });
});
