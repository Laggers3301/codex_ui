import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const backendRequire = createRequire(path.join(root, 'backend/package.json'));
const Fastify = backendRequire('fastify');
const origin = 'http://127.0.0.1:4575';
const output = path.join(root, 'output/pets/official-desktop/qa');
fs.mkdirSync(output, { recursive: true });
const updatesDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-update-browser-'));
process.env.CODEX_WEB_PETS_DIR = path.join(root, 'data/backend/pets');
process.env.CODEX_WEB_UI_UPDATE_DIR = updatesDirectory;
process.env.CODEX_WEB_SESSION_SECRET = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
const { registerPetRoutes } = await import(pathToFileURL(path.join(root, 'backend/server/pets.ts')));
const { registerUiUpdateRoutes, publishUiUpdate } = await import(pathToFileURL(path.join(root, 'backend/server/uiUpdates.ts')));
const app = Fastify();
registerPetRoutes(app);
registerUiUpdateRoutes(app);
await app.ready();
function cookieFor(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + 600_000 })).toString('base64url');
  return `${payload}.${crypto.createHmac('sha256', process.env.CODEX_WEB_SESSION_SECRET).update(payload).digest('base64url')}`;
}
const cookie = cookieFor('gyj');
const headers = { cookie: `codex_remote_session_4575=${cookie}` };
const before = (await app.inject({ method: 'GET', url: '/api/pets', headers })).json();
assert.equal(before.pets[0].name, 'MilkLoong');
assert.equal(before.pets.length, 10);
const other = { cookie: `codex_remote_session_4575=${cookieFor('__shared_pet_browser_check__')}` };
assert.equal((await app.inject({ method: 'GET', url: '/api/pets', headers: other })).json().pets.length, 10);
let thumbnailBytes = 0;
for (const pet of before.pets) {
  const response = await app.inject({ method: 'GET', url: pet.thumbnailUrl, headers: other });
  assert.equal(response.statusCode, 200);
  thumbnailBytes += response.rawPayload.length;
  assert.equal((await app.inject({ method: 'GET', url: pet.thumbnailUrl, headers: { ...other, 'if-none-match': response.headers.etag } })).statusCode, 304);
}
publishUiUpdate('browser-shared-pets-1');
const browser = await chromium.launch({ executablePath: '/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const results = [];
async function newContext(scenario) {
  const context = await browser.newContext({ viewport: scenario.viewport, isMobile: scenario.mobile, hasTouch: scenario.mobile, reducedMotion: 'no-preference' });
  await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
  await context.addInitScript(theme => {
    localStorage.setItem('codex-web-user-id', 'gyj');
    localStorage.setItem('codex-web-color-theme', theme);
  }, scenario.theme);
  return context;
}
try {
  for (const scenario of [
    { name: 'desktop-dark', viewport: { width: 1440, height: 960 }, theme: 'dark', mobile: false },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light', mobile: true },
  ]) {
    publishUiUpdate(`browser-shared-pets-${scenario.name}`);
    const context = await newContext(scenario);
    const page = await context.newPage();
    const errors = [], imageRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    let prefs = { ...before.prefs, visible: false };
    // Exercise the new real authenticated handlers before the protected turn's
    // deferred restart. Only user preference PATCHes stay in browser memory.
    await context.route(/\/api\/(pets(?:\/[^?]*)?|ui-updates(?:\/seen)?)(?:\?.*)?$/, async route => {
      const request = route.request();
      const url = new URL(request.url()).pathname;
      if (url.includes('/pets/')) imageRequests.push(url);
      if (request.method() === 'PATCH') {
        prefs = { ...prefs, ...request.postDataJSON() };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(prefs) });
      }
      const response = await app.inject({ method: request.method(), url, headers, ...(request.postData() ? { payload: request.postData(), headers: { ...headers, 'content-type': 'application/json' } } : {}) });
      let body = response.rawPayload;
      if (url === '/api/pets') body = Buffer.from(JSON.stringify({ ...response.json(), prefs, ...prefs }));
      return route.fulfill({ status: response.statusCode, headers: response.headers, body });
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const account = page.locator('.v2AccountTrigger');
    await account.waitFor({ state: 'visible', timeout: 60_000 });
    const dot = account.locator('.accountUpdateIndicator');
    await page.waitForFunction(() => document.querySelector('.accountUpdateIndicator')?.dataset.visible === 'true');
    assert.equal(await dot.textContent(), '');
    if (!scenario.mobile) {
      await page.getByRole('button', { name: '折叠侧边栏' }).click();
      await page.waitForTimeout(500);
      const a = await account.boundingBox(), d = await dot.boundingBox();
      assert.ok(d.x >= a.x && d.x + d.width <= a.x + a.width && d.y >= a.y && d.y + d.height <= a.y + a.height, 'collapsed dot stays inside account trigger');
      await page.screenshot({ path: path.join(output, 'desktop-dark-collapsed-update-dot.png') });
      await page.getByRole('button', { name: '展开侧边栏' }).click();
      await page.waitForTimeout(500);
    }
    await account.click();
    await page.waitForFunction(() => document.querySelector('.accountUpdateIndicator')?.dataset.visible === 'false');
    await page.getByRole('button', { name: '我的宠物' }).click();
    const picker = page.getByRole('dialog', { name: '宠物' });
    await picker.waitFor({ state: 'visible' });
    assert.equal(await picker.locator('.petChoice').count(), 10);
    const thumbnailsStarted = performance.now();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.petChoice canvas')).length === 10 && Array.from(document.querySelectorAll('.petChoice canvas')).every(canvas => {
      const bytes = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      return bytes.some((value, index) => index % 4 === 3 && value > 0);
    }));
    const allVisibleAfterMs = Math.round(performance.now() - thumbnailsStarted);
    assert.equal(imageRequests.filter(url => url.endsWith('/spritesheet')).length, 0, 'opening picker must not request any full atlas');
    assert.equal(new Set(imageRequests.filter(url => url.endsWith('/thumbnail'))).size, 10);
    assert.equal(await picker.locator('.petChoice').first().textContent(), 'MilkLoong');
    for (const pet of before.pets) {
      const card = picker.getByRole('button', { name: pet.name, exact: true });
      await card.scrollIntoViewIfNeeded();
      assert.equal(await card.locator('span').evaluate(element => getComputedStyle(element).fontSize), '14px');
    }
    await picker.locator('.petGrid').evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(output, `${scenario.name}-shared-fast-picker.png`) });
    await picker.getByRole('button', { name: 'Codex', exact: true }).click();
    await picker.getByRole('button', { name: '显示宠物', exact: true }).click();
    if (scenario.mobile) await page.getByRole('button', { name: '折叠侧边栏' }).click();
    const canvas = page.locator('.petBuddyFloat canvas');
    await canvas.waitFor({ state: 'visible' });
    await page.waitForTimeout(700);
    const frames = new Set();
    for (let i = 0; i < 5; i++) {
      frames.add(await canvas.evaluate(element => element.toDataURL()));
      await page.waitForTimeout(160);
    }
    assert.ok(frames.size > 1);
    assert.equal(new Set(imageRequests.filter(url => url.endsWith('/spritesheet'))).size, 1, 'only the visible selected pet loads its full atlas');
    await page.screenshot({ path: path.join(output, `${scenario.name}-shared-visible.png`) });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await account.waitFor({ state: 'attached', timeout: 60_000 });
    await page.waitForTimeout(800);
    assert.equal(await dot.getAttribute('data-visible'), 'false', 'reload preserves read state');
    assert.equal((await app.inject({ method: 'GET', url: '/api/ui-updates', headers })).json().hasUnseen, false, 'server keeps cross-device read state');
    assert.equal((await app.inject({ method: 'GET', url: '/api/ui-updates', headers: other })).json().hasUnseen, true, 'other users remain unread');
    publishUiUpdate(`browser-shared-pets-next-${scenario.name}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.accountUpdateIndicator')?.dataset.visible === 'true', { timeout: 60_000 });
    assert.deepEqual(errors, []);
    results.push({ scenario: scenario.name, allThumbnailsVisible: true, thumbnailBytes, sourceHandlers: true, allVisibleAfterMs, first: 'MilkLoong', fullAtlasesLoadedOnOpen: 0, animationFrames: frames.size, updateAcknowledgementPersists: true, nextUpdateShowsDot: true, pageErrors: 0 });
    await context.close();
  }
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/pets', headers })).json().prefs, before.prefs, 'production preferences untouched');
  const report = { passed: true, ui: 'built 4575 App', backend: 'new source handlers in isolated Fastify; protected production not restarted during test', preferencesPersisted: false, results };
  fs.writeFileSync(path.join(output, 'shared-fast-acceptance.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  await app.close();
  fs.rmSync(updatesDirectory, { recursive: true, force: true });
}
