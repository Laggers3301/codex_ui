import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
const output = new URL("../data/backend/file-download-20261022/", import.meta.url);
await fs.mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.QA_CHROMIUM_PATH ?? "/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const bytes = Buffer.from("original-file-content\n中文\n\u0000\u0001", "utf8");
const results = [], errors = [];
try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 393, height: 780 } : { width: 1200, height: 850 }, isMobile: mobile, hasTouch: mobile, acceptDownloads: true });
    await context.addInitScript(() => {
      window.__shareCalls = 0;
      Object.defineProperty(navigator, "share", { configurable: true, value: async () => { window.__shareCalls++; } });
      Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    let denied = false, downloads = 0;
    page.on("download", () => downloads++);
    await page.route("**/fixture-file?*", route => route.fulfill(denied ? { status: 403, body: "Denied" } : { status: 200, contentType: "application/octet-stream", body: bytes }));
    await page.goto("http://127.0.0.1:4191/tests/fileDownload.browser.html");
    const names = ["报告 空格.pdf", "draft.docx", "table.xlsx", "slides.pptx", "bundle.zip", "page.html", "image.png"];
    for (const [index, name] of names.entries()) {
      await page.getByRole("combobox", { name: "测试文件" }).selectOption(name);
      await page.getByRole("button", { name: "文件操作", exact: true }).click();
      if (index === 0) {
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, mobile ? "light" : "dark");
        await page.waitForTimeout(250);
        await page.screenshot({ path: new URL(mobile ? "mobile-light.png" : "desktop-dark.png", output).pathname });
      }
      const pending = page.waitForEvent("download");
      await page.getByRole("button", { name: "下载文件", exact: true }).click();
      const download = await pending;
      assert.equal(download.suggestedFilename(), name);
      assert.equal(await download.failure(), null);
      assert.deepEqual(await fs.readFile(await download.path()), bytes);
      assert.equal(await page.evaluate(() => window.__shareCalls), 0, "download never invokes system sharing");
      await page.waitForFunction(() => document.querySelector('[role="status"]').textContent === "");
    }
    await page.getByRole("button", { name: "文件操作", exact: true }).click();
    await page.getByRole("button", { name: "分享文件", exact: true }).click();
    await page.waitForFunction(() => window.__shareCalls === 1);
    assert.equal(downloads, names.length, "explicit sharing does not trigger a download");
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent === "");
    denied = true;
    await page.getByRole("button", { name: "文件操作", exact: true }).click();
    await page.getByRole("button", { name: "下载文件", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent.includes("403"));
    assert.equal(downloads, names.length, "denied requests do not save an error document as a file");
    denied = false;
    await page.evaluate(() => delete navigator.share);
    await page.getByRole("button", { name: "文件操作", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "分享文件", exact: true }).count(), 0);
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载文件", exact: true }).click();
    assert.equal(await (await pending).failure(), null);
    results.push({ mobile, files: names.length, originalBytes: true, shareIsSeparate: true, deniedRequestBlocked: true, downloadWithoutWebShare: true });
    await context.close();
  }
  assert.deepEqual(errors, []);
  await fs.writeFile(new URL("results.json", output), JSON.stringify({ results, errors }, null, 2));
  console.log(JSON.stringify({ results, errors }, null, 2));
} finally { await browser.close(); }
