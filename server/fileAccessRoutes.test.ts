import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

// Production layout in a temporary directory: <pool>/data/{auth,backend,uploads}.
describe("project file routes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("refuse protected files and other members' uploads on every file entry point", async () => {
    const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-access-routes-")));
    const pool = path.join(temporary, "pool");
    const usersRoot = path.join(temporary, "users");
    const uploads = path.join(pool, "data", "uploads");
    const uploadLink = path.join(temporary, "codex_remote_uploads");
    for (const dir of [path.join(pool, "data", "auth"), path.join(pool, "data", "backend"), path.join(uploads, "alice", "t1"), path.join(uploads, "bob", "t1")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(uploads, uploadLink);
    fs.writeFileSync(path.join(pool, "data", "auth", "session-secret"), "fixture");
    fs.writeFileSync(path.join(pool, "data", "auth", "member-passwords.json"), "{}");
    fs.writeFileSync(path.join(pool, "data", "backend", "codex-web.sqlite"), "fixture");
    fs.writeFileSync(path.join(uploads, "alice", "t1", "mine.png"), "png");
    fs.writeFileSync(path.join(uploads, "bob", "t1", "theirs.png"), "png");
    vi.stubEnv("CODEX_WEB_USER_WORKSPACE_ROOT", usersRoot);
    vi.stubEnv("CODEX_WEB_ALLOW_OUTSIDE_PROJECT_ROOT", "true");
    vi.stubEnv("CODEX_WEB_PROJECT_ROOT", temporary);
    vi.stubEnv("CODEX_WEB_DATA_DIR", path.join(pool, "data", "backend"));
    vi.stubEnv("CODEX_WEB_UPLOAD_TMP_DIR", uploadLink);
    vi.stubEnv("CODEX_WEB_AUTH_MODE", "member");
    vi.stubEnv("CODEX_WEB_SESSION_SECRET", "file-access-routes-test-only");
    vi.resetModules();

    let app: ReturnType<typeof Fastify> | undefined;
    let store: any;
    try {
      const [{ registerRoutes }, { createSessionCookie }, { ProjectStore }] = await Promise.all([
        import("./routes.js"), import("./auth.js"), import("./db.js")
      ]);
      store = new ProjectStore(path.join(temporary, "store.sqlite"));
      app = Fastify();
      registerRoutes(app, { getPendingServerRequests: () => [], request: async () => ({}) } as any, store, { backgroundIndexing: false });
      const cookie = createSessionCookie("alice").split(";")[0];
      const projects = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
      const projectId = projects.json().data[0].id as string;
      const workspace = path.join(usersRoot, "alice");
      fs.writeFileSync(path.join(workspace, "page.html"), "<script>alert(1)</script>");
      fs.writeFileSync(path.join(workspace, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
      fs.writeFileSync(path.join(workspace, "photo.png"), "png");
      fs.writeFileSync(path.join(workspace, "notes.md"), "# notes");
      fs.symlinkSync(path.join(pool, "data", "auth", "session-secret"), path.join(workspace, "notes.txt"));
      const get = (route: "raw" | "preview", target: string) =>
        app!.inject({ method: "GET", url: `/api/projects/${projectId}/files/${route}?path=${encodeURIComponent(target)}`, headers: { cookie } });

      for (const target of [
        path.join(pool, "data", "auth", "session-secret"),
        path.join(pool, "data", "auth", "member-passwords.json"),
        path.join(pool, "data", "backend", "codex-web.sqlite"),
        "../../pool/data/auth/session-secret",
        "notes.txt",
        "/proc/self/environ"
      ]) {
        for (const route of ["raw", "preview"] as const) {
          const response = await get(route, target);
          expect(response.statusCode, `${route} ${target}`).toBe(403);
          expect(response.body).not.toContain("fixture");
        }
      }
      // send-local refuses before any SSH settings are consulted.
      const sent = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/files/send-local`, headers: { cookie },
        payload: { path: path.join(pool, "data", "auth", "member-passwords.json") }
      });
      expect(sent.statusCode).toBe(403);

      expect((await get("raw", path.join(uploadLink, "alice", "t1", "mine.png"))).statusCode).toBe(200);
      expect((await get("raw", path.join(uploadLink, "bob", "t1", "theirs.png"))).statusCode).toBe(403);
      expect((await get("preview", path.join(uploads, "bob", "t1", "theirs.png"))).statusCode).toBe(403);

      const html = await get("raw", "page.html");
      expect(html.statusCode).toBe(200);
      expect(html.headers["x-content-type-options"]).toBe("nosniff");
      expect(html.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'");
      expect((await get("raw", "chart.svg")).headers["content-security-policy"]).toContain("sandbox");
      const image = await get("raw", "photo.png");
      expect(image.headers["x-content-type-options"]).toBe("nosniff");
      expect(image.headers["content-security-policy"]).toBeUndefined();
      const preview = await get("preview", "notes.md");
      expect(preview.statusCode).toBe(200);
      expect(preview.headers["x-content-type-options"]).toBe("nosniff");
      expect(preview.json().data.content).toBe("# notes");

      const health = await app.inject({ method: "GET", url: "/api/health", headers: { cookie } });
      expect(health.json()).toMatchObject({ ok: true, branchImplementation: "load-balanced-native-v3", codexPendingApprovals: 0 });
      expect(health.json()).not.toHaveProperty("projectRoot");
      expect(health.json()).not.toHaveProperty("allowOutsideProjectRoot");
    } finally {
      await app?.close();
      store?.close();
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
});
