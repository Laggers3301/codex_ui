import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "./db.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("conversation attribution (H)", () => {
  it("keeps who ran a conversation after its project is removed, without restoring access", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-archive-")); roots.push(root);
    const store = new ProjectStore(path.join(root, "store.sqlite"));
    try {
      store.ensureUser("zyr");
      const project = store.createProject({ name: "root", rootPath: root, userId: "zyr" });
      store.registerThreadOwner({ threadId: "t-1", userId: "zyr", projectId: project.id, rootPath: root });
      expect(store.getThreadAttributionUserId("t-1")).toBe("zyr");
      expect(store.deleteProject(project.id, "zyr")).toBe(true);
      expect(store.getThreadOwner("t-1")).toBeNull();
      expect(store.userCanAccessThread("t-1", "zyr")).toBe(false);
      expect(store.getThreadAttributionUserId("t-1")).toBe("zyr");
      expect(store.getThreadAttributionUserId("never-owned")).toBeNull();
    } finally { store.close(); }
  });

  it("reports unowned conversations and their inferable owner without writing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-report-")); roots.push(root);
    const home = path.join(root, "account"); fs.mkdirSync(home);
    const webFile = path.join(root, "web.sqlite");
    const store = new ProjectStore(webFile);
    store.ensureUser("zyr"); store.ensureUser("gyj");
    const project = store.createProject({ name: "gyj", rootPath: path.join(root, "gyj"), userId: "gyj" });
    store.registerThreadOwner({ threadId: "owned", userId: "gyj", projectId: project.id, rootPath: project.rootPath });
    store.close();
    // A conversation whose project was removed before thread_owner_archive existed: only the
    // execution settings written by its owner's session remain.
    const legacy = new DatabaseSync(webFile);
    legacy.prepare("INSERT INTO thread_execution_settings (thread_id, user_id, sandbox_mode, approval_policy, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("lost-web", "zyr", "danger-full-access", "never", new Date().toISOString());
    legacy.close();
    const state = new DatabaseSync(path.join(home, "state_5.sqlite"));
    state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT NOT NULL, originator TEXT, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    const insert = state.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?)");
    const now = Math.floor(Date.now() / 1000);
    insert.run("owned", "vscode", "codex_web_console", project.rootPath, now);
    insert.run("lost-web", "vscode", "codex_web_console", "/", now);
    insert.run("cli-run", "cli", null, path.join(project.rootPath, "sub"), now);
    insert.run("child", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "owned" } } }), null, "/", now);
    state.close();
    const poolFile = path.join(root, "pool.json");
    fs.writeFileSync(poolFile, JSON.stringify({ accounts: [{ id: "a", label: "a", codexHome: home }] }));
    const before = fs.readFileSync(webFile);
    const script = fileURLToPath(new URL("../scripts/report-unowned-threads.mjs", import.meta.url));
    const output = execFileSync(process.execPath, ["--no-warnings", script, "--pool", poolFile, "--db", webFile, "--details"], { encoding: "utf8" });
    expect(output).toContain("Unowned conversations (no thread_owners / side_chats / thread_owner_archive row): 2");
    expect(output).toContain("1 are sub-agents");
    expect(output).toMatch(/lost-web\ta\tweb \(app-server\)\tzyr\tthread_execution_settings\tthread_owner_archive only \(project removed\)/);
    expect(output).toMatch(/cli-run\ta\tnative cli \(CLI\)\tgyj\tcwd_project_only\tthread_owners \(project exists\) \(manual review\)/);
    expect(fs.readFileSync(webFile).equals(before)).toBe(true);
  });
});
