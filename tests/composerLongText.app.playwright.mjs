import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// Exercise the real App and its sibling controls, not just the isolated editor.
// All API and socket traffic is fulfilled locally; no credentials or real turns.
const origin = process.env.COMPOSER_TEST_ORIGIN ?? "http://127.0.0.1:5212";
const switches = Number(process.env.COMPOSER_TEST_SWITCHES ?? 18);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const userId = "long-text-qa";
const project = { id: "long-text-project", name: "长文本切换验收", rootPath: "/fixture", userId, defaultModel: "gpt-6.1-sol", defaultReasoningEffort: "medium", defaultSandbox: "danger-full-access", defaultApprovalPolicy: "never" };
const threads = ["a", "b", "c"].map(letter => ({ id: `long-text-${letter}`, sessionId: `long-text-${letter}`, name: `测试会话 ${letter.toUpperCase()}`, cwd: "/fixture", updatedAt: 1, createdAt: 1, status: "completed", turns: [{ id: `turn-${letter}`, status: "completed", items: [{ id: `answer-${letter}`, type: "agentMessage", text: `这是会话 ${letter.toUpperCase()}` }] }] }));
const browser = await chromium.launch({ headless: true });
try {
  for (const width of (process.env.COMPOSER_TEST_WIDTHS ?? "1280,390").split(",").map(Number)) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 720, serviceWorkers: "block" });
    const page = await context.newPage();
    const errors = [], keyWarnings = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (/same key|unique.*key/i.test(message.text())) keyWarnings.push(message.text()); });
    await page.addInitScript(({ userId, projectId }) => {
      localStorage.setItem("codex-web-user-id", userId);
      localStorage.setItem(`codex-v2-project-${userId}`, projectId);
      localStorage.setItem(`codex-v2-expanded-projects-${userId}`, JSON.stringify([projectId]));
      window.longTextRequests = [];
      class FixtureSocket extends EventTarget {
        static OPEN = 1; static CONNECTING = 0; static CLOSED = 3; readyState = 0;
        constructor() {
          super();
          setTimeout(() => {
            this.readyState = 1; this.dispatchEvent(new Event("open"));
            this.emit({ type: "hello", data: { liveState: this.snapshot(), turnProgress: [], pendingServerRequests: [] } });
          }, 20);
        }
        snapshot() { return { activeTurns: [], agentMessages: [], reasoningMessages: [], toolItems: [] }; }
        emit(data) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
        send(raw) {
          const message = JSON.parse(raw); window.longTextRequests.push(message.type);
          if (message.type === "transport.ping") this.emit({ type: "transport.pong" });
          else if (message.type === "live.state") this.emit({ type: "live.state", data: this.snapshot() });
          else if (message.requestId) this.emit({ type: "ack", requestId: message.requestId, ok: true, data: { data: [] } });
        }
        close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
      }
      window.WebSocket = FixtureSocket;
    }, { userId, projectId: project.id });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json = { data: [] };
      if (path === "/api/users") json = { data: [{ id: userId, name: userId }], defaultUserId: userId, lockedToLoginUser: true };
      else if (path === "/api/projects") json = { data: [project], projectRoot: "/fixture" };
      else if (path === `/api/projects/${project.id}/threads`) json = { data: threads };
      else if (threads.some(thread => path === `/api/threads/${thread.id}`)) json = { thread: threads.find(thread => path.endsWith(thread.id)), history: { totalItems: 1, returnedItems: 1, before: 0, hasOlder: false } };
      else if (path.endsWith("/execution-settings")) json = { data: { sandbox: "danger-full-access", approvalPolicy: "never" } };
      else if (path.endsWith("/context") || path.endsWith("/side-chat")) json = { data: null };
      else if (path.endsWith("/subagents")) json = { data: [], page: { total: 0, activeCount: 0, historyCount: 0, hasMore: false } };
      else if (path === "/api/pets") json = { pets: [], activePetId: null, visible: false, position: null };
      else if (path === "/api/codex/account-pool") json = { data: { accounts: [] } };
      else if (path === "/api/codex/provider-quotas") json = { data: { items: [], loading: false } };
      else if (path === "/api/models") json = { data: [{ id: "sol", label: "Sol", model: "gpt-6.1-sol", effort: "medium" }] };
      else if (path === "/api/remote-folders/catalog") json = { ownerUserId: userId, data: { hosts: [], recent: [] } };
      await route.fulfill({ json });
    });
    const composer = page.locator(".conversation > .composer");
    const trigger = composer.getByRole("button", { name: "长文本输入", exact: true });
    await page.goto(`${origin}/?project=${project.id}&thread=${threads[0].id}`);
    await page.getByText("这是会话 A", { exact: true }).waitFor();
    // Loading a deep-linked conversation closes the phone drawer on a timer.
    // Wait for that close before opening it, including fast production builds.
    if (width < 720) await expect(page.locator(".mobileSidebarToggle")).toHaveAttribute("aria-expanded", "false");
    for (let index = 0; index < switches; index++) {
      const thread = threads[(index + 1) % threads.length];
      if (width < 720) await page.locator(".mobileSidebarToggle").click();
      await page.locator(`[data-thread-id="${thread.id}"] .threadSelectButton`).click();
      await expect(page.locator(`[data-thread-id="${thread.id}"]`)).toHaveClass(/\bselected\b/);
      await page.getByText(thread.turns[0].items[0].text, { exact: true }).waitFor();
      if (width < 720) await expect(page.locator(".mobileSidebarToggle")).toHaveAttribute("aria-expanded", "false");
      const count = await trigger.count();
      assert.equal(count, 1, `width=${width}, switch=${index + 1}: only one long-text button; warnings=${keyWarnings.slice(0, 2).join(";")}`);
      assert.equal(await composer.locator(".voiceInput").count(), 1);
      assert.equal(await page.locator("dialog.composerLongTextDialog").count(), 1);
      await trigger.click();
      const text = `会话 ${thread.name}\n第 ${index + 1} 次编辑`;
      await page.getByRole("textbox", { name: "长文本内容" }).fill(text);
      await page.getByRole("dialog", { name: "长文本输入" }).getByRole("button", { name: "完成", exact: true }).click();
      await trigger.click();
      assert.equal(await page.getByRole("textbox", { name: "长文本内容" }).inputValue(), text);
      await page.getByRole("button", { name: "关闭长文本输入", exact: true }).click();
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(keyWarnings, []);
    assert(!await page.evaluate(() => window.longTextRequests.some(type => ["turn.start", "thread.start", "turn.steer"].includes(type))));
    console.log(JSON.stringify({ width, switches, buttonsPerComposer: 1, dialogs: 1, editsPreserved: true, errors, keyWarnings }));
    await context.close();
  }
} finally { await browser.close(); }
