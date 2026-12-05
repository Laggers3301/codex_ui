import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
const frontend = resolve(import.meta.dirname, "..");
const output = resolve(frontend, "../output/qa/free-text-question-20261013");
await mkdir(output, { recursive: true });
const url = "http://127.0.0.1:5186/tests/questionTool.browser.html";
const vite = spawn(process.execPath, [resolve(frontend, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "5186", "--strictPort"], { cwd: frontend, stdio: "ignore" });
let browser;
const results = [];
try {
  for (let n = 0; n < 60; n++) { try { if ((await fetch(url)).ok) break; } catch {} await delay(250); }
  browser = await chromium.launch({ headless: true });
  for (const mobile of [false, true]) for (const theme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: mobile, hasTouch: mobile });
    const page = await context.newPage(); const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url);
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    const card = page.locator(".toolQuestionCard");
    await card.waitFor(); await delay(320);
    assert.equal(await page.locator(".toolQuestionOption").count(), 0);
    await page.getByText("模拟工具接收回执", { exact: true }).click();
    assert.equal(await card.count(), 1, "accepted receipt must not dismiss the question");
    assert.equal(await page.getByText('{"accepted":true}', { exact: true }).count(), 0);
    const input = page.getByRole("textbox");
    await input.fill("/data1/gyj/验收脚本.py");
    await page.getByText("模拟发送失败", { exact: true }).click();
    await page.getByRole("button", { name: "发送自定义答案" }).click();
    await delay(260);
    assert.equal(await card.count(), 1, "failure must preserve the question");
    assert.equal(await input.inputValue(), "/data1/gyj/验收脚本.py");
    const style = await input.evaluate((el) => ({ color: getComputedStyle(el).color, font: getComputedStyle(el).fontSize, background: getComputedStyle(el.parentElement).backgroundColor }));
    assert.notEqual(style.color, style.background);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: resolve(output, `${mobile ? "mobile" : "desktop"}-${theme}.png`) });
    await input.press("Enter");
    await page.getByTestId("answer").getByText("/data1/gyj/验收脚本.py", { exact: true }).waitFor();
    // Content remains mounted during nonlinear exit; then fully leaves layout.
    assert.equal(await page.locator(".toolQuestionPresence[aria-hidden=true]").count(), 1);
    await card.waitFor({ state: "detached" });
    assert.equal(await page.locator(".toolQuestionPresence").count(), 0);
    assert.deepEqual(errors, []);
    results.push({ mobile, theme, style, receiptKeptPending: true, failurePreserved: true, replyClosed: true });
    await context.close();
  }
  const page = await browser.newPage(); await page.goto(url + "?multiple");
  await page.getByRole("button", { name: /先测试/ }).click();
  assert.equal(await page.getByTestId("answer").textContent(), "");
  await page.getByRole("textbox", { name: "自行输入答案：请提供验收脚本路径" }).fill("test.py");
  await page.getByRole("button", { name: "发送自定义答案" }).nth(1).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="answer"]').textContent.includes("test.py"));
  assert.match(await page.getByTestId("answer").textContent(), /先执行哪一步？：先测试\n请提供验收脚本路径：test.py/);
  await page.locator(".toolQuestionCard").waitFor({ state: "detached" });
  results.push({ mixedQuestions: true });
  await writeFile(resolve(output, "browser-results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally { await browser?.close(); vite.kill("SIGTERM"); }
