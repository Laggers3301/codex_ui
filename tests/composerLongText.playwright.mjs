import assert from "node:assert/strict";
import { chromium, webkit, expect } from "@playwright/test";

const origin = process.env.COMPOSER_TEST_ORIGIN ?? "http://127.0.0.1:5212";
const engine = process.env.COMPOSER_TEST_BROWSER ?? "chromium";
const browser = await ({ chromium, webkit }[engine]).launch({ headless: true });
try {
  for (const width of (process.env.COMPOSER_TEST_WIDTHS ?? "390,320,1280").split(",").map(Number)) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: width < 720, hasTouch: width < 720 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/tests/composerLongText.browser.html");
    const trigger = page.getByRole("button", { name: "长文本输入", exact: true });
    const dialog = page.getByRole("dialog", { name: "长文本输入" });
    const textarea = page.getByRole("textbox", { name: "长文本内容" });
    const currentValue = async () => JSON.parse(await page.getByTestId("value").textContent());
    const submitted = async () => JSON.parse(await page.getByTestId("submitted").textContent());
    await trigger.click();
    await textarea.waitFor();
    assert.equal(await textarea.inputValue(), "现有草稿");
    await textarea.press("End");
    await textarea.press("Enter");
    await textarea.pressSequentially("second line");
    assert.equal(await textarea.inputValue(), "现有草稿\nsecond line");
    assert.deepEqual(await submitted(), []);
    const text = "第一行\n第二行\n\n中文与 emoji 🙂\n- 列表\n\n```python\nprint('hello')\n```\n末尾保留\n";
    await textarea.fill(text);
    assert.equal(await currentValue(), text);
    await page.screenshot({ path: `/tmp/composer-long-text-open-${width}.png` });
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await submitted(), []);
    const controls = await page.locator('.composerControlRow').boundingBox();
    const inputAction = await trigger.boundingBox();
    const sendAction = await page.getByRole("button", { name: "发送", exact: true }).boundingBox();
    assert(controls.x >= 0 && controls.x + controls.width <= width + 1, JSON.stringify(controls));
    assert(inputAction.x + inputAction.width <= sendAction.x && sendAction.x + sendAction.width <= width + 1);
    await trigger.click();
    assert.equal(await textarea.inputValue(), text);
    await textarea.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await currentValue(), text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    assert.deepEqual(await submitted(), [text]);

    await trigger.click();
    await textarea.fill("");
    await dialog.getByRole("button", { name: "关闭长文本输入" }).click();
    assert.equal(await currentValue(), "");
    await trigger.click();
    await textarea.fill(text.repeat(100));
    await page.evaluate(() => window.changeLongTextScope("bob:thread-a"));
    await dialog.waitFor({ state: "hidden" });
    await trigger.click();
    assert.equal(await textarea.inputValue(), "");
    await page.evaluate(() => window.changeLongTextScope("alice:thread-a"));
    await trigger.click();
    assert.equal(await textarea.inputValue(), text.repeat(100));
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    assert.equal(await page.locator(".composerLongTextUpdate").count(), 0, "The update dot stays read for this account across conversation switches");

    // Model a mobile keyboard and viewport panning, without claiming to drive
    // an actual OS keyboard or system IME in a headless browser.
    await page.evaluate(() => {
      const viewport = Object.assign(new EventTarget(), { width: innerWidth, height: 300, offsetTop: 90, offsetLeft: 0 });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    });
    await trigger.click();
    await textarea.fill("键盘弹出后\n仍然可以换行");
    await page.evaluate(() => {
      Object.assign(window.visualViewport, { height: 240, offsetTop: 120 });
      window.visualViewport.dispatchEvent(new Event("resize"));
      window.visualViewport.dispatchEvent(new Event("scroll"));
    });
    const bounds = await dialog.boundingBox();
    const done = await dialog.getByRole("button", { name: "完成", exact: true }).boundingBox();
    assert(bounds.y >= 120 && bounds.y + bounds.height <= 360, JSON.stringify(bounds));
    assert(done.y >= 120 && done.y + done.height <= 360, JSON.stringify(done));
    assert.equal(await textarea.evaluate(element => getComputedStyle(element).fontSize), "16px");
    assert.deepEqual(await submitted(), [text]);
    await page.screenshot({ path: `/tmp/composer-long-text-${width}.png`, fullPage: true });
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await page.evaluate(() => window.disableLongText(true));
    await expect(trigger).toBeDisabled();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ engine, width, newlineWithoutSend: true, multilineRoundTrip: true, emptyAndLongDrafts: true, accountIsolation: true, keyboardViewport: bounds, errors }));
    await context.close();
  }
} finally { await browser.close(); }
