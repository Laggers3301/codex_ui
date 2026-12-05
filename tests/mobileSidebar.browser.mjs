import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium, webkit } from "@playwright/test";

const origin = process.env.QA_ORIGIN ?? "http://127.0.0.1:5221";
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const engine = process.env.QA_BROWSER === "webkit" ? webkit : chromium;
const browser = await engine.launch({ headless: true });
const output = new URL("../output/qa/mobile-sidebar-close/", import.meta.url);
await fs.mkdir(output, { recursive: true });
const results = [];
try {
  for (const width of [393, 430]) for (const theme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: { width, height: 852 }, hasTouch: true });
    const page = await context.newPage();
    const errors = []; page.on("pageerror", e => errors.push(e.message));
    await page.goto(origin + "/tests/mobileSidebar.browser.html");
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    const nav = page.locator("#conversation-sidebar");
    for (const method of ["tap", "swipe", "short-swipe"]) {
      if (method !== "short-swipe") { await page.locator("#open").click(); await page.waitForTimeout(380); }
      const samples = await page.evaluate(async method => {
        const nav = document.querySelector("#conversation-sidebar"), samples = [], begin = performance.now();
        const sampling = new Promise(resolve => {
          function step(t) {
            const box = nav.getBoundingClientRect();
            samples.push({ t: t - begin, x: box.x, right: box.right, width: box.width, closed: nav.classList.contains("collapsed") });
            if (t - begin < 800) requestAnimationFrame(step); else resolve();
          }
          requestAnimationFrame(step);
        });
        if (method === "tap") document.querySelector(".mobileSidebarBackdrop").click();
        else {
          const target = method === "swipe" ? nav : document.querySelector(".messages");
          const from = method === "swipe" ? 280 : 55, to = method === "swipe" ? 50 : 85;
          function fire(type, x) { const touch = new Touch({ identifier: 1, target, clientX: x, clientY: 240 }); target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : [touch], changedTouches: [touch] })); }
          fire("touchstart", from);
          for (let i = 1; i <= 8; i++) { fire("touchmove", from + (to - from) * i / 8); await new Promise(requestAnimationFrame); }
          fire("touchend", to);
        }
        await sampling; return samples;
      }, method);
      const widths = samples.map(s => s.width);
      assert.ok(Math.max(...widths) - Math.min(...widths) < .5, "drawer width must not jump on close");
      // After reaching the closed edge, it must never become exposed again.
      const hiddenAt = samples.findIndex(s => s.right < 1);
      if (method !== "short-swipe") assert.ok(hiddenAt >= 0, "drawer reaches the closed edge");
      if (hiddenAt >= 0 && method !== "short-swipe") assert.ok(samples.slice(hiddenAt).every(s => s.right < 1), "closed drawer must never rebound into view");
      if (method === "tap") for (let i = 1; i < samples.length; i++) assert.ok(samples[i].right <= samples[i - 1].right + 1, "closing trajectory stays monotonic");
      assert.equal(await nav.evaluate(el => el.classList.contains("collapsed")), true);
      results.push({ browser: process.env.QA_BROWSER ?? "chromium", width, theme, method, samples, errors });
    }
    await page.screenshot({ path: new URL(`${process.env.QA_BROWSER ?? "chromium"}-${width}-${theme}.png`, output).pathname });
    assert.deepEqual(errors, []);
    await context.close();
  }
  await fs.writeFile(new URL(`${process.env.QA_BROWSER ?? "chromium"}-results.json`, output), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ checks: results.length, errors: 0, output: output.pathname }));
} finally { await browser.close(); }
