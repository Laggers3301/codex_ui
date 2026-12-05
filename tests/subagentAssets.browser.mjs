import { chromium } from "@playwright/test";
import assert from "node:assert/strict";

const chromiumPath = "/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome";
const baseUrl = process.env.SUBAGENT_ASSET_FIXTURE_URL ?? "http://127.0.0.1:5190";
const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  const pageErrors = [];
  const requests = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => {
    if (request.url().includes("/files/raw?")) requests.push(new URL(request.url()).searchParams.get("path"));
  });
  await page.route("**/api/projects/**/files/raw?**", route => route.fulfill({
    status: 200,
    contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64")
  }));
  await page.goto(`${baseUrl}/tests/streamReveal.browser.html`, { waitUntil: "domcontentloaded" });
  const first = "新增流式文字 第一段\n\n![idle](decoded/idle.png)\n\n`20261003-nailong-v2/decoded/idle.png`；`decoded/waving.png`。绝对 `/absolute/path.png`。原图 ![source](/home/user/generated_images/base.png)。越界 ![escape](../../outside.png)。URL https://example.test/assets/remote.png";
  await page.evaluate(value => window.setFixtureText(value), first);
  await page.locator("[data-stream-start]").first().waitFor();
  await page.waitForTimeout(80);
  const animation = await page.locator("[data-stream-start]").first().evaluate(element => {
    const style = getComputedStyle(element);
    const effect = element.getAnimations()[0]?.effect;
    return { animation: effect?.constructor.name, duration: effect?.getComputedTiming().duration, opacity: style.opacity };
  });
  assert.equal(animation.animation, "KeyframeEffect");
  assert.equal(animation.duration, 250);
  assert.ok(Number(animation.opacity) >= 0 && Number(animation.opacity) <= 1);
  await page.evaluate(value => window.setFixtureText(value), `${first}\n\n第二段追加`);
  await page.waitForTimeout(120);
  const nextAnimation = await page.locator("[data-stream-start]").last().evaluate(element => ({
    animation: element.getAnimations()[0]?.effect?.constructor.name,
    duration: element.getAnimations()[0]?.effect?.getComputedTiming().duration
  }));
  assert.equal(nextAnimation.animation, "KeyframeEffect", "later stream delta also receives the reveal animation");
  assert.equal(nextAnimation.duration, 250);
  await page.waitForTimeout(100);
  assert.ok(requests.includes("/workspace/nailong/decoded/idle.png"), `relative Markdown image resolved against cwd: ${requests}`);
  assert.ok(requests.includes("/workspace/nailong/20261003-nailong-v2/decoded/idle.png"), `relative path extraction preserves the full token: ${requests}`);
  assert.ok(requests.includes("/workspace/nailong/decoded/waving.png"), `relative path preview resolved against cwd: ${requests}`);
  assert.ok(requests.includes("/absolute/path.png"));
  assert.ok(requests.includes("/home/user/generated_images/base.png"));
  assert.ok(requests.includes("relative.png"), "ordinary non-subagent relative Markdown images keep project-root routing");
  assert.ok(!requests.some(path => path?.includes("outside.png")), "cwd-escaping paths do not fall back to raw requests");
  assert.match(await page.locator("body").innerText(), /路径超出子代理工作目录/);
  assert.ok(!requests.includes("/decoded/idle.png"));
  assert.ok(!requests.includes("/waving.png"));
  assert.ok(!requests.some(path => path?.includes("example.test")), "HTTPS URL paths are not project file requests");
  await page.evaluate(value => window.setFixtureText(value), "![上传图](/tmp/codex_remote_uploads/gyj/test/image.png)");
  await page.getByRole("button", { name: "上传图", exact: true }).waitFor();
  const testedMessage = page.locator(".messageMarkdown").first();
  const singleImage = testedMessage.locator(".inlineImageButton");
  await singleImage.waitFor();
  assert.equal(await singleImage.count(), 1, "an explicit Markdown image is not also inferred from its path");
  assert.equal(await testedMessage.locator("[data-inferred-image]").count(), 0);
  const imageStyles = await singleImage.evaluate(button => {
    const outer = getComputedStyle(button), image = getComputedStyle(button.querySelector("img"));
    return { padding: outer.padding, border: outer.borderTopWidth, background: outer.backgroundColor, radius: image.borderRadius };
  });
  assert.equal(imageStyles.padding, "0px");
  assert.equal(imageStyles.border, "0px");
  assert.equal(imageStyles.background, "rgba(0, 0, 0, 0)");
  assert.notEqual(imageStyles.radius, "0px", "only the outer card is removed; the image stays rounded");
  assert.deepEqual(pageErrors, []);
  console.log(JSON.stringify({ result: "PASS", animation, nextAnimation, requests }));
} finally {
  await browser.close();
}
