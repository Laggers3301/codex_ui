import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import { expect, it, vi } from "vitest";
import { ProjectStore } from "./db.js";

function multipartBody(files: Array<{ name: string; data: Buffer }>) {
  const boundary = "----codex-upload-fixture";
  const chunks: Buffer[] = [];
  for (const file of files) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), file.data, Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
}

it("rejects an over-limit upload with 413 and a readable message and leaves no partial files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upload-limits-"));
  const uploads = path.join(dir, "uploads");
  vi.stubEnv("CODEX_WEB_DATA_DIR", path.join(dir, "server-data"));
  vi.stubEnv("CODEX_WEB_UPLOAD_TMP_DIR", uploads);
  vi.stubEnv("CODEX_WEB_AUTH_MODE", "member");
  vi.resetModules();
  const store = new ProjectStore(path.join(dir, "store.sqlite"));
  store.ensureUser("alice", "alice");
  const project = store.createProject({ name: "test", rootPath: dir, userId: "alice" });
  const app = Fastify();
  try {
    const [{ registerRoutes }, { createSessionCookie }] = await Promise.all([import("./routes.js"), import("./auth.js")]);
    // Same plugin limits as index.ts.
    await app.register(multipart, { limits: { fileSize: 64 * 1024 * 1024, files: 12 } });
    registerRoutes(app, { request: async () => ({}) } as any, store, { backgroundIndexing: false });
    const headers = { cookie: createSessionCookie("alice") };
    const url = `/api/projects/${project.id}/files/upload`;
    const small = { name: "photo.jpg", data: Buffer.from("jpeg-bytes") };

    const ok = multipartBody([small, { name: "note.txt", data: Buffer.from("hello") }]);
    const accepted = await app.inject({ method: "POST", url, headers: { ...headers, ...ok.headers }, payload: ok.payload });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json().data).toHaveLength(2);
    const keep = filesUnder(uploads);
    expect(keep).toHaveLength(2);

    // Before: HTTP 500 "request file too large", with photo.jpg and the truncated video left on disk.
    const tooLarge = multipartBody([small, { name: "video.mov", data: Buffer.alloc(64 * 1024 * 1024 + 1) }]);
    const rejected = await app.inject({ method: "POST", url, headers: { ...headers, ...tooLarge.headers }, payload: tooLarge.payload });
    expect(rejected.statusCode).toBe(413);
    expect(rejected.json().error).toContain("64 MB");
    expect(filesUnder(uploads)).toEqual(keep);

    // Before: HTTP 500 "reach files limit".
    const tooMany = multipartBody(Array.from({ length: 13 }, (_, index) => ({ name: `p${index}.jpg`, data: Buffer.from("x") })));
    const many = await app.inject({ method: "POST", url, headers: { ...headers, ...tooMany.headers }, payload: tooMany.payload });
    expect(many.statusCode).toBe(413);
    expect(many.json().error).toContain("12 个文件");
    expect(filesUnder(uploads)).toEqual(keep);
  } finally {
    await app.close(); store.close(); vi.unstubAllEnvs(); vi.resetModules();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
