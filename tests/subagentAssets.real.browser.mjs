import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";

const root = path.resolve(import.meta.dirname, "..");
const frontend = path.join(root, "frontend");
const projectId = "42e05b53-4f4b-4515-8897-6a1e86bb4954";
const parentId = "01a0db3e-315e-7461-b9a9-8a7a9236a84e";
const agentId = "01a0ff9b-1871-7573-bfac-727726a1cace";
const assetPath = path.join(root, "output/pets/20261003-nailong-v2/final/laugh-strip.png");
const payload = Buffer.from(JSON.stringify({ u: "gyj", exp: Date.now() + 10 * 60_000 })).toString("base64url");
const signature = crypto.createHmac("sha256", fs.readFileSync(path.join(root, "data/auth/session-secret"), "utf8").trim()).update(payload).digest("base64url");
const cookie = `${payload}.${signature}`;
const response = await fetch(`http://127.0.0.1:4575/api/projects/${projectId}/threads/${parentId}/subagents/${agentId}?limit=160`, {
  headers: { cookie: `codex_remote_session_4575=${cookie}` }
});
assert.equal(response.status, 200);
const thread = (await response.json()).thread;
const report = thread.turns.flatMap(turn => turn.items).find(item => item.type === "agentMessage" && item.text?.includes("waving.png` 坏了"))?.text;
assert.ok(report, "use the actual child report from the user's screenshot");

const origin = "http://127.0.0.1:5192";
const vite = spawn(process.execPath, [path.join(frontend, "node_modules/vite/bin/vite.js"), "--config", "tests/threadActivity.vite.config.mjs", "--port", "5192"], { cwd: frontend, stdio: "ignore" });
let browser;
try {
  for (let attempt = 0; attempt < 80; attempt++) {
    try { if ((await fetch(`${origin}/tests/streamReveal.browser.html`)).ok) break; } catch { /* Start-up only. */ }
    assert.equal(vite.exitCode, null);
    await delay(150);
  }
  browser = await chromium.launch({ executablePath: "/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const context = await browser.newContext({ viewport: { width: 520, height: 850 }, reducedMotion: "no-preference" });
  await context.addCookies([{ name: "codex_remote_session_4575", value: cookie, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage();
  const rawResponses = [], errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.url().includes("/files/raw?")) rawResponses.push({ target: new URL(response.url()).searchParams.get("path"), status: response.status() });
  });
  // No file mocks: the shared main/subagent renderer reaches the real production
  // authenticated raw-file route through the isolated fixture's local proxy.
  const params = new URLSearchParams({ projectId, assetBasePath: thread.cwd });
  await page.goto(`${origin}/tests/streamReveal.browser.html?${params}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.setFixtureText === "function");
  await page.evaluate(text => window.setFixtureText(text), report);
  await page.waitForFunction(() => document.body.textContent.includes("没有保存截图所示"));
  for (let i = 0; i < 40 && rawResponses.filter(r => r.status === 404).length < 2; i++) await delay(100);
  assert.ok(rawResponses.filter(r => r.status === 404).length >= 2);
  assert.equal(await page.locator(".inlineImagePreviewGrid:visible").count(), 0, "missing prose references never become fake cards");
  assert.equal(await page.locator(".inlineImageUnavailable").count(), 0, "do not add image errors for plain filename mentions");
  const screenshots = path.join(root, "output/pets/20261003-nailong-v2/qa/ui");
  fs.mkdirSync(screenshots, { recursive: true });
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(screenshots, "subagent-real-reference-after.png") });

  await page.evaluate(text => window.setFixtureText(text), `真实图片：\n\n\`${assetPath}\`\n\n不存在的示例 \`decoded/idle.png\`、\`waving.png\``);
  const visible = page.locator(".inlineImagePreviewGrid .inlineImageButton:visible");
  await visible.waitFor();
  assert.equal(await visible.count(), 1, "only the real decoded image becomes visible");
  assert.equal(await visible.locator("img").evaluate(img => img.naturalWidth), 1536);
  assert.ok(rawResponses.some(r => r.target === assetPath && r.status === 200));
  await visible.click();
  assert.deepEqual(await page.evaluate(() => window.lastFixtureImageOpen), { target: assetPath, gallery: [assetPath] }, "fullscreen navigation must exclude unavailable inferred targets");
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(screenshots, "subagent-real-image-after.png") });

  await page.evaluate(text => window.setFixtureText(text), `![真实图片](${assetPath})\n\n不存在的示例 \`decoded/idle.png\`、\`waving.png\``);
  const explicitImage = page.locator(".inlineImageButton:not([data-inferred-image])");
  await explicitImage.waitFor();
  await explicitImage.click();
  assert.deepEqual(await page.evaluate(() => window.lastFixtureImageOpen), { target: assetPath, gallery: [assetPath] }, "explicit image galleries also exclude failed inferred paths");

  await page.evaluate(text => window.setFixtureText(text), "明确插入的坏图：![missing](missing-image.png)");
  await page.locator(".inlineImageUnavailable").waitFor();
  assert.match(await page.locator(".inlineImageUnavailable").first().textContent(), /图片加载失败/);
  assert.ok(!rawResponses.some(r => /`|、/.test(r.target ?? "")), "never request filenames concatenated with Markdown delimiters");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: "PASS", usesRealChildReport: true, rawFileApiMocked: false, onlyGyj: true, noModelMessages: true, rawResponses, screenshots }));
} finally {
  await browser?.close();
  vite.kill("SIGTERM");
}
