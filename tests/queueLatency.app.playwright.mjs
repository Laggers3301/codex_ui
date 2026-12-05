import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// Real App, entirely mocked API/WebSocket. No production queue or model calls.
const origin = process.env.QUEUE_TEST_ORIGIN ?? "http://127.0.0.1:4575";
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const userId = "queue-latency-qa", threadId = "queue-fixture", turnId = "running-fixture";
const project = { id: "queue-project", name: "排队验收", rootPath: "/fixture", userId,
  defaultModel: "gpt-6.1-sol", defaultReasoningEffort: "medium", defaultSandbox: "danger-full-access", defaultApprovalPolicy: "never" };
const thread = { id: threadId, name: "排队验收", cwd: "/fixture", updatedAt: 1, createdAt: 1,
  status: { type: "active" }, turns: [{ id: turnId, status: "inProgress", items: [{ id: "answer", type: "agentMessage", text: "测试中的回答" }] }] };
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width < 720, serviceWorkers: "block" });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(({ userId, projectId, threadId, turnId }) => {
      localStorage.setItem("codex-web-user-id", userId);
      localStorage.setItem(`codex-v2-project-${userId}`, projectId);
      const fixture = window.queueFixture = { requests: [], pending: null, added: false, listReplies: 0 };
      class FixtureSocket extends EventTarget {
        static OPEN = 1; static CONNECTING = 0; static CLOSED = 3; readyState = 0;
        constructor() { super(); fixture.socket = this; setTimeout(() => {
          this.readyState = 1; this.dispatchEvent(new Event("open"));
          this.emit({ type: "hello", data: { liveState: this.snapshot(), turnProgress: [], pendingServerRequests: [] } });
        }, 20); }
        snapshot() { return { activeTurns: [{ threadId, turnId, status: "running", startedAt: new Date().toISOString() }], agentMessages: [], reasoningMessages: [], toolItems: [] }; }
        emit(message) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
        send(raw) {
          const message = JSON.parse(raw); fixture.requests.push(message.type);
          if (message.type === "transport.ping") this.emit({ type: "transport.pong" });
          else if (message.type === "live.state") this.emit({ type: "live.state", data: this.snapshot() });
          else if (message.type === "turn.queue.add") { fixture.pending = message; fixture.added = true; }
          else if (message.type === "turn.queue.list") {
            // Hold the post-add list indefinitely. Controls must unlock on ack.
            if (!fixture.added) { fixture.listReplies++; this.emit({ type: "ack", requestId: message.requestId, ok: true, data: { threadId, data: [] } }); }
          } else if (message.requestId) this.emit({ type: "ack", requestId: message.requestId, ok: true, data: {} });
        }
        close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
      }
      window.WebSocket = FixtureSocket;
      fixture.accept = () => {
        const message = fixture.pending;
        fixture.ackAt = performance.now();
        fixture.socket.emit({ type: "ack", requestId: message.requestId, ok: true, data: {
          queuedSubmission: { id: "accepted-queue", input: [{ type: "text", text: message.prompt }], clientUserMessageId: message.requestId }
        } });
      };
    }, { userId, projectId: project.id, threadId, turnId });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      let json = { data: [] };
      if (path === "/api/users") json = { data: [{ id: userId, name: userId }], defaultUserId: userId, lockedToLoginUser: true };
      else if (path === "/api/projects") json = { data: [project], projectRoot: "/fixture" };
      else if (path === `/api/projects/${project.id}/threads`) json = { data: [thread] };
      else if (path === `/api/threads/${threadId}`) json = { thread, history: { totalItems: 1, returnedItems: 1, before: 0, hasOlder: false } };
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
    await page.goto(`${origin}/?project=${project.id}&thread=${threadId}`);
    await page.getByText("测试中的回答", { exact: true }).waitFor();
    if (width < 720) await expect(page.locator(".mobileSidebarToggle")).toHaveAttribute("aria-expanded", "false");
    await page.locator(".composerRichInput[contenteditable=true]").fill("排队反馈延迟测试");
    await page.locator(".composerSendActions .sendButton").click();
    const steer = page.locator(".queuedSubmissionStrip .queuedSteerButton");
    await expect(steer).toBeVisible();
    await expect(steer).toBeDisabled();
    await expect(page.locator(".queuedSubmissionLabel")).toHaveText("排队中");
    const listRepliesBefore = await page.evaluate(() => window.queueFixture.listReplies);
    await page.evaluate(() => window.queueFixture.accept());
    await expect(steer).toBeEnabled({ timeout: 1000 });
    const result = await page.evaluate(() => ({ ackToEnabledMs: Math.round(performance.now() - window.queueFixture.ackAt),
      listReplies: window.queueFixture.listReplies, requests: window.queueFixture.requests,
      animationDuration: getComputedStyle(document.querySelector(".queuedSubmissionStrip")).animationDuration }));
    assert.equal(result.listReplies, listRepliesBefore, "no queue/list response was needed to enable controls");
    assert.equal(result.animationDuration, "0.18s");
    assert(!result.requests.some(type => ["turn.start", "thread.start", "turn.steer", "turn.queue.steer"].includes(type)));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ width, ackToEnabledMs: result.ackToEnabledMs, listResponseNotRequired: true, animationDuration: result.animationDuration, errors }));
    await context.close();
  }
} finally { await browser.close(); }
