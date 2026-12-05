import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const origin = process.env.COMPOSER_TEST_ORIGIN ?? "http://127.0.0.1:5218";
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const source = String.raw`其中 \(\theta,\eta\) 为物理参数。

\[
\pi(\xi\mid\mathcal D_e,s)\propto p(\xi)\exp\!\left[-\tfrac12\left\|\Sigma^{-1/2}(\hat y(\xi;s)-y)\right\|^2\right]
\]

公式后的文字必须保留。`;
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 720, serviceWorkers: "block" });
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/tests/composerLongText.browser.html");
    const input = page.locator(".composerRichInput[contenteditable=true]");
    await input.waitFor();
    const value = async () => JSON.parse(await page.getByTestId("value").textContent());
    const trigger = page.getByRole("button", { name: "长文本输入", exact: true });
    const dialog = page.getByRole("dialog", { name: "长文本输入" });
    const textarea = page.getByRole("textbox", { name: "长文本内容" });
    await input.evaluate(element => element.editor.commands.clearContent());
    await input.evaluate((element, text) => {
      element.editor.commands.focus("end");
      const clipboardData = new DataTransfer(); clipboardData.setData("text/plain", text);
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, source);
    await expect(input.locator(".katex")).toHaveCount(2);
    assert((await value()).includes(String.raw`\pi(\xi\mid\mathcal D_e,s)`));
    assert(!(await value()).includes(String.raw`\\pi`), "paste must not double LaTeX backslashes");
    await trigger.click();
    await textarea.fill(source);
    await dialog.getByRole("button", { name: "预览", exact: true }).click();
    await expect(dialog.locator(".composerMathPreview .katex")).toHaveCount(2);
    await page.screenshot({ path: `/tmp/composer-math-preview-${width}.png` });
    assert.equal(await value(), source, "rendering must not mutate the raw draft");
    await dialog.getByRole("button", { name: "返回编辑", exact: true }).click();
    assert.equal(await textarea.inputValue(), source);
    const edited = source.replaceAll("\\theta", "\\phi");
    await textarea.fill(edited);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await expect(input.locator(".katex")).toHaveCount(2);
    assert.equal(await value(), edited);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    assert.deepEqual(JSON.parse(await page.getByTestId("submitted").textContent()), [edited]);
    // The raw editor remains available, and code is never converted to math.
    await trigger.click();
    await textarea.fill("`\\(x\\)`\n\n```latex\n\\[y\\]\n```\n\n$\\badcommand{$");
    await dialog.getByRole("button", { name: "预览", exact: true }).click();
    await expect(dialog.locator(".composerMathPreview pre code")).toHaveText("\\[y\\]\n");
    assert.equal(await dialog.locator(".composerMathPreview .katex").count(), 0);
    await dialog.getByRole("button", { name: "完成", exact: true }).click();
    await input.evaluate(element => element.editor.commands.clearContent());
    await input.click();
    await input.pressSequentially(String.raw`\(x^2\)`);
    await expect(input.locator('[data-type="inline-math"] .katex')).toHaveCount(1);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ width, pastedMathRendered: true, sourcePreserved: true, sourceEditAndSend: true, codeProtected: true, typedMathRendered: true, errors, realMessagesSent: 0 }));
    await context.close();
  }
} finally { await browser.close(); }
