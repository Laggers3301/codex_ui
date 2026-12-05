import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = "/srv/codex_zerotier_remote/users/example-user/account-pool-4575";
const origin = "http://127.0.0.1:4575";
const petId = "bc5921f3-615d-4186-af3c-97ab9e0f7e32";
const petDir = path.join(root, "data/backend/pets/5f3956fe7305d30c44adb06fd7c8ca72d7d5f4564a81e203bb9517aa7b106139");
const catalog = JSON.parse(fs.readFileSync(path.join(petDir, "index.json"), "utf8"));
const pet = catalog.pets.find((item) => item.id === petId);
assert.ok(pet, "gyj private catalog contains the requested pet");
const spritesheet = fs.readFileSync(path.join(petDir, `${petId}.png`));
const laugh = fs.readFileSync(path.join(petDir, `${petId}-laugh.png`));
const screenshots = path.join(root, "output/pets/20261003-nailong-v2/qa/ui");
fs.mkdirSync(screenshots, { recursive: true });

// Create the short-lived signed session in memory. Never print either secret or cookie.
const payload = Buffer.from(JSON.stringify({ u: "gyj", exp: Date.now() + 10 * 60_000 })).toString("base64url");
const secret = fs.readFileSync(path.join(root, "data/auth/session-secret"), "utf8").trim();
const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
const signedSession = `${payload}.${signature}`;

const browser = await chromium.launch({ executablePath: "/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const results = [];
try {
  for (const scenario of [
    { name: "desktop-dark", viewport: { width: 1440, height: 960 }, theme: "dark" },
    { name: "mobile-light", viewport: { width: 390, height: 844 }, theme: "light" },
  ]) {
    const mobile = scenario.name.startsWith("mobile");
    const context = await browser.newContext({ viewport: scenario.viewport, reducedMotion: "no-preference", isMobile: mobile, hasTouch: mobile });
    await context.addCookies([{ name: "codex_remote_session_4575", value: signedSession, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
    await context.addInitScript(({ theme }) => {
      localStorage.setItem("codex-web-user-id", "gyj");
      localStorage.setItem("codex-web-color-theme", theme);
    }, { theme: scenario.theme });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let prefs = { activePetId: null, visible: false, position: { x: 0.82, y: 0.78 } };
    let petGets = 0;
    let patchCount = 0;
    await page.route("**/api/pets**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname;
      if (pathname === "/api/pets" && request.method() === "GET") {
        petGets++;
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ pets: [pet], ...prefs, prefs }) });
      }
      if ((pathname === "/api/pets/prefs" || pathname === "/api/pets/preferences") && request.method() === "PATCH") {
        patchCount++;
        prefs = { ...prefs, ...request.postDataJSON() };
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ prefs }) });
      }
      if (pathname === pet.spritesheetUrl && request.method() === "GET") {
        return route.fulfill({ status: 200, contentType: "image/png", body: spritesheet, headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
      }
      if (pathname === pet.laughSpritesheetUrl && request.method() === "GET") {
        return route.fulfill({ status: 200, contentType: "image/png", body: laugh, headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
      }
      throw new Error(`Unexpected pets request: ${request.method()} ${pathname}`);
    });

    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".v2AccountTrigger").waitFor({ state: "visible", timeout: 60_000 });
    assert.equal(petGets > 0, true, "app requested pet preferences through the in-memory mock");
    assert.equal(await page.locator(".petBuddyFloat").count(), 0, "pet is hidden by default");
    await page.locator(".v2AccountTrigger").click();
    await page.getByRole("button", { name: "我的宠物" }).click();
    const picker = page.getByRole("dialog", { name: "宠物" });
    await picker.waitFor({ state: "visible" });
    for (const selector of ["header strong", "header small", ".petChoice span", ".petUpload", ".petEmpty"]) {
      assert.equal(await picker.locator(selector).first().evaluate(element => getComputedStyle(element).fontSize), "14px", `uniform picker type scale: ${selector}`);
    }
    const opticalInputSize = await picker.locator(".petSearch input").evaluate(element => {
      const style = getComputedStyle(element);
      return parseFloat(style.fontSize) * (style.transform === "none" ? 1 : new DOMMatrix(style.transform).a);
    });
    assert.equal(opticalInputSize, 14);
    if (mobile) assert.equal(await picker.locator(".petSearch input").evaluate(element => getComputedStyle(element).fontSize), "16px");
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(screenshots, `${scenario.name}-shell-picker.png`), fullPage: false });
    await page.getByRole("button", { name: /爆笑奶龙/ }).click();
    await page.getByRole("button", { name: "显示宠物" }).click();
    if (scenario.name.startsWith("mobile")) {
      await page.getByRole("button", { name: "折叠侧边栏" }).click();
      await page.locator(".threadList.collapsed").waitFor({ state: "attached" });
      await page.waitForTimeout(450);
    }
    await page.locator(".petBuddyFloat canvas").waitFor({ state: "visible" });
    await page.waitForTimeout(800);

    const composer = page.locator(".composer").first();
    const composerBox = await composer.boundingBox();
    const petBox = await page.locator(".petBuddyFloat").boundingBox();
    assert.ok(composerBox && petBox, "composer and pet are laid out in the real shell");
    assert.ok(composerBox.width > 0 && composerBox.height > 0, "composer has a visible layout box");
    if (scenario.name.startsWith("mobile")) {
      assert.ok(composerBox.x >= 0 && composerBox.x + composerBox.width <= scenario.viewport.width + 1, "mobile composer fits within the viewport");
    }
    const overlapX = petBox.x < composerBox.x + composerBox.width && petBox.x + petBox.width > composerBox.x;
    const overlapY = petBox.y < composerBox.y + composerBox.height && petBox.y + petBox.height > composerBox.y;
    assert.equal(overlapX && overlapY, false, "pet does not cover composer content area");
    await page.screenshot({ path: path.join(screenshots, `${scenario.name}-shell-visible.png`), fullPage: false });
    assert.equal(patchCount, 2, "selection and visibility patches were intercepted in memory only");
    assert.equal(prefs.activePetId, petId);
    assert.equal(prefs.visible, true);
    assert.deepEqual(errors, [], `no uncaught shell errors (${scenario.name})`);
    results.push({ scenario: scenario.name, screenshot: `${scenario.name}-shell-visible.png`, petVisible: true, composerOverlap: false, preferenceWritesPersisted: false, pageErrors: errors.length });
    await context.close();
  }
  console.log(JSON.stringify({ result: "passed", onlyGyj: true, noModelMessages: true, onlyPetsApiMocked: true, screenshots, scenarios: results }, null, 2));
} finally {
  await browser.close();
}
