import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// All API and WebSocket traffic is mocked. The synthetic image is UI geometry,
// not a scientific rendering and never touches real conversations or files.
const origin = process.env.IMAGE_TEST_ORIGIN ?? "http://127.0.0.1:4575";
const baseline = process.env.IMAGE_TEST_BASELINE === "1";
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const userId = "image-resize-qa", projectId = "image-project", threadId = "image-thread";
const project = { id: projectId, name: "图片缩放验收", rootPath: "/fixture", userId, defaultModel: "gpt-6.1-sol", defaultReasoningEffort: "medium", defaultSandbox: "danger-full-access", defaultApprovalPolicy: "never" };
const thread = { id: threadId, name: "图片缩放验收", cwd: "/fixture", updatedAt: 1, createdAt: 1,
  status: { type: "idle" }, turns: [{ id: "image-turn", status: "completed", items: [{ id: "image-answer", type: "agentMessage", text: "![缩放验收](fixture.png)" }] }] };
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1315"><rect width="900" height="1315" fill="#fff"/><path d="M0 0L900 1315M900 0L0 1315" stroke="#889" stroke-width="4"/></svg>';
// Headless Chromium otherwise hides scrollbars, which masks this exact bug.
const browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
try {
  for (const mobile of baseline ? [false] : [false, true]) {
    const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1440, height: 900 }, hasTouch: mobile, serviceWorkers: "block" });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(({ userId, projectId }) => {
      localStorage.setItem("codex-web-user-id", userId);
      localStorage.setItem(`codex-v2-project-${userId}`, projectId);
      window.imageFixtureWrites = [];
      class FixtureSocket extends EventTarget {
        static OPEN = 1; static CONNECTING = 0; static CLOSED = 3; readyState = 0;
        constructor() { super(); setTimeout(() => { this.readyState = 1; this.dispatchEvent(new Event("open")); this.emit({ type: "hello", data: { liveState: this.snapshot(), turnProgress: [], pendingServerRequests: [] } }); }, 20); }
        snapshot() { return { activeTurns: [], agentMessages: [], reasoningMessages: [], toolItems: [] }; }
        emit(message) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
        send(raw) {
          const message = JSON.parse(raw);
          if (/^(turn\.start|thread\.start|turn\.steer|turn\.interrupt|turn\.queue\.(add|steer|delete|update))$/.test(message.type)) window.imageFixtureWrites.push(message.type);
          if (message.type === "transport.ping") this.emit({ type: "transport.pong" });
          else if (message.type === "live.state") this.emit({ type: "live.state", data: this.snapshot() });
          else if (message.requestId) this.emit({ type: "ack", requestId: message.requestId, ok: true, data: { data: [] } });
        }
        close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
      }
      window.WebSocket = FixtureSocket;
    }, { userId, projectId });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (/\/files\/(raw|download)/.test(path)) return route.fulfill({ contentType: "image/svg+xml", body: image });
      let json = { data: [] };
      if (path === "/api/users") json = { data: [{ id: userId, name: userId }], defaultUserId: userId, lockedToLoginUser: true };
      else if (path === "/api/projects") json = { data: [project], projectRoot: "/fixture" };
      else if (path === `/api/projects/${projectId}/threads`) json = { data: [thread] };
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
    await page.goto(`${origin}/?project=${projectId}&thread=${threadId}`);
    if (mobile) await expect(page.locator(".mobileSidebarToggle")).toHaveAttribute("aria-expanded", "false");
    await page.locator(".inlineImageButton").first().click();
    await page.locator(".imageViewerImage.ready").waitFor();
    for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "放大图片", exact: true }).click();
    if (!mobile) {
      const width = await page.evaluate(() => {
        const stage = document.querySelector(".imageViewerStage");
        const probe = document.createElement("div");
        probe.style.cssText = "position:fixed;width:100px;height:100px;overflow:scroll";
        document.body.append(probe);
        const gutter = probe.offsetWidth - probe.clientWidth; probe.remove();
        const scale = Math.min(1, (stage.offsetHeight - 48) / 1315) * 1.25 ** 4;
        return Math.ceil(900 * scale + 40 + gutter - 5);
      });
      // Cross the horizontal-scrollbar threshold while vertical scrolling is on.
      await page.setViewportSize({ width, height: 900 });
    }
    const sample = async () => {
      await page.waitForTimeout(900); // Let the 380ms zoom motion settle first.
      return page.evaluate(async () => {
        const stage = document.querySelector(".imageViewerStage"), img = document.querySelector(".imageViewerImage");
        const labels = new Set(), widths = new Set(), heights = new Set();
        for (let i = 0; i < 100; i++) {
          await new Promise(requestAnimationFrame);
          labels.add(document.querySelector(".imageViewerZoomValue").textContent);
          widths.add(img.style.width); heights.add(stage.clientHeight);
        }
        return { labels: [...labels], imageWidths: [...widths], stageHeights: [...heights], gutter: stage.offsetWidth - stage.clientWidth };
      });
    };
    const result = await sample();
    if (baseline) assert(result.labels.length > 1, "baseline must reproduce the oscillation");
    else {
      assert.equal(result.labels.length, 1, "zoom percentage must remain steady");
      assert.equal(result.imageWidths.length, 1, "settled image size must not oscillate");
      await page.setViewportSize({ width: mobile ? 420 : 1510, height: 940 });
      const resized = await sample();
      assert.equal(resized.imageWidths.length, 1);
      await page.getByRole("button", { name: "缩小图片", exact: true }).click();
      assert.equal((await sample()).imageWidths.length, 1);
      await page.locator(".imageViewerZoomControls .imageViewerZoomValue").click();
      const reset = await sample();
      assert.equal(reset.imageWidths.length, 1);
      assert.equal(await page.locator(".imageViewerStage").evaluate(stage => stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight), true);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.imageFixtureWrites), []);
    console.log(JSON.stringify({ baseline, mobile, ...result, errors, productionWrites: 0 }));
    await context.close();
  }
} finally { await browser.close(); }
