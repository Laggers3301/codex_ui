import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { CodexBridge } from "./codexBridge.js";
import { ProjectStore } from "./db.js";
import { registerRoutes } from "./routes.js";
vi.mock("./archivedThreadIndex.js", () => ({ readArchivedThreadIndex: vi.fn().mockResolvedValue({ available: false, incomplete: false, data: [] }) }));

// 200 conversations; every tenth starts with a pasted document or a branch
// handoff summary (12,000 characters), the rest with an ordinary question.
const long = (index: number) => `请结合主会话上下文，基于下面选中的文字回答问题。\n\n选中文字：\n${`第${index}段：模型日志与配置说明。`.repeat(800)}`.slice(0, 12_000);
const short = (index: number) => `帮我检查第 ${index} 个接口为什么在手机上加载很慢 🙂`;

it("sends a bounded preview per conversation in the thread list", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "thread-list-preview-"));
  const store = new ProjectStore(path.join(root, "test.sqlite"));
  const project = store.createProject({ name: "project", rootPath: root });
  const threads = Array.from({ length: 200 }, (_, index) => {
    store.registerThreadOwner({ threadId: `t${index}`, userId: "admin", projectId: project.id, rootPath: root });
    const preview = index % 10 === 0 ? long(index) : short(index);
    return { id: `t${index}`, preview, name: preview.split("\n")[0].slice(0, 80), cwd: root, createdAt: 1, updatedAt: 1000 - index, turns: [] };
  });
  const bridge = { request: async (method: string) => method === "thread/list" ? { data: threads, nextCursor: null } : {} } as unknown as CodexBridge;
  const app = Fastify();
  registerRoutes(app, bridge, store, { backgroundIndexing: false });
  try {
    const response = await app.inject({ method: "GET", url: `/api/projects/${project.id}/threads` });
    expect(response.statusCode).toBe(200);
    const rows = response.json().data as Array<{ id: string; preview: string; name: string }>;
    // Before: 714 KB of JSON for this list (each long first prompt in full); after: 87 KB.
    console.log(JSON.stringify({ responseBytes: response.rawPayload.length }));
    expect(response.rawPayload.length).toBeLessThan(100_000);
    expect(rows).toHaveLength(200);
    for (const row of rows) {
      const original = threads.find(thread => thread.id === row.id)!;
      expect(row.name).toBe(original.name);
      if (Array.from(original.preview).length <= 280) expect(row.preview).toBe(original.preview);
      else {
        expect(Array.from(row.preview)).toHaveLength(281);
        expect(original.preview.startsWith(row.preview.slice(0, -1))).toBe(true);
        expect(row.preview.endsWith("…")).toBe(true);
        // The side-question marker the sidebar filters on is still present.
        expect(row.preview).toContain("选中文字：");
      }
    }
  } finally { await app.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
