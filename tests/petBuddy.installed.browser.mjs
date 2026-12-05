import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = '/srv/codex_zerotier_remote/users/example-user/account-pool-4575';
const origin = 'http://127.0.0.1:4575';
const archive = path.join(root, 'output/pets/official-desktop');
const expected = JSON.parse(fs.readFileSync(path.join(archive, 'installed-manifest.json'), 'utf8')).pets;
const screenshots = path.join(archive, 'qa');
fs.mkdirSync(screenshots, { recursive: true });
const secret = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
function session(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + 10 * 60_000 })).toString('base64url');
  return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
}
const cookie = session('gyj');
async function catalog() {
  const response = await fetch(origin + '/api/pets', { headers: { cookie: `codex_remote_session_4575=${cookie}` } });
  assert.equal(response.status, 200);
  return response.json();
}
const before = await catalog();
for (const pet of expected) {
  assert.ok(before.pets.some(item => item.id === pet.id && item.version === 2), `installed original v2: ${pet.name}`);
  const shared = await fetch(origin + `/api/pets/${pet.id}/spritesheet`, { headers: { cookie: `codex_remote_session_4575=${session('__pet_isolation_check__')}` } });
  assert.equal(shared.status, 200, 'bundled pets are shared with authenticated identities');
  await shared.body?.cancel();
}
assert.equal((await fetch(origin + `/api/pets/${expected[0].id}/spritesheet`)).status, 401);
const browser = await chromium.launch({ executablePath: '/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const results = [];
try {
  for (const scenario of [
    { name: 'desktop-dark', viewport: { width: 1440, height: 960 }, theme: 'dark', mobile: false },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light', mobile: true },
  ]) {
    const context = await browser.newContext({ viewport: scenario.viewport, isMobile: scenario.mobile, hasTouch: scenario.mobile, reducedMotion: 'no-preference' });
    await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
    await context.addInitScript(({ theme }) => {
      localStorage.setItem('codex-web-user-id', 'gyj');
      localStorage.setItem('codex-web-color-theme', theme);
    }, { theme: scenario.theme });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let prefs = { ...before.prefs }, writes = 0;
    // All GET/list/image requests hit the real deployed server. Intercept only
    // preference mutations so visual acceptance does not change user choices.
    for (const suffix of ['prefs', 'preferences']) {
      await page.route(`**/api/pets/${suffix}`, async route => {
        assert.equal(route.request().method(), 'PATCH');
        prefs = { ...prefs, ...route.request().postDataJSON() };
        writes++;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(prefs) });
      });
    }
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('.v2AccountTrigger').waitFor({ state: 'visible', timeout: 60_000 });
    await page.locator('.v2AccountTrigger').click();
    await page.getByRole('button', { name: '我的宠物' }).click();
    const picker = page.getByRole('dialog', { name: '宠物' });
    await picker.waitFor({ state: 'visible' });
    assert.equal(await picker.locator('.petChoice').count(), before.pets.length);
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.petChoice canvas')).every(canvas => {
      const rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      return rgba.some((value, index) => index % 4 === 3 && value > 0);
    }));
    for (const pet of expected) {
      const card = picker.getByRole('button', { name: pet.name, exact: true });
      await card.scrollIntoViewIfNeeded();
      assert.equal(await card.locator('span').evaluate(element => getComputedStyle(element).fontSize), '14px');
    }
    await picker.locator('.petGrid').evaluate(element => { element.scrollTop = 0; });
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(screenshots, `${scenario.name}-installed-picker.png`) });
    await picker.getByRole('button', { name: 'Codex', exact: true }).click();
    assert.equal(await picker.locator('.petVisibilityToggle').evaluate(element => getComputedStyle(element).fontSize), '14px', 'selected-pet visibility action uses the same type scale');
    if (prefs.visible) await picker.getByRole('button', { name: '关闭', exact: true }).click();
    else await picker.getByRole('button', { name: '显示宠物', exact: true }).click();
    if (scenario.mobile) {
      await page.getByRole('button', { name: '折叠侧边栏' }).click();
      await page.locator('.threadList.collapsed').waitFor({ state: 'attached' });
    }
    const canvas = page.locator('.petBuddyFloat canvas');
    await canvas.waitFor({ state: 'visible' });
    await page.waitForTimeout(600);
    const frames = new Set();
    for (let frame = 0; frame < 6; frame++) {
      frames.add(await canvas.evaluate(element => element.toDataURL()));
      await page.waitForTimeout(170);
    }
    assert.ok(frames.size > 1, 'the original deployed Codex sheet is animating');
    await page.screenshot({ path: path.join(screenshots, `${scenario.name}-installed-visible.png`) });
    assert.deepEqual(errors, []);
    results.push({ scenario: scenario.name, realImageRequests: true, allThumbnailsVisible: true, fonts: '14px', uniqueAnimationFrames: frames.size, preferenceWritesPersisted: false, interceptedPreferenceWrites: writes, pageErrors: errors.length });
    await context.close();
  }
  assert.deepEqual((await catalog()).prefs, before.prefs, 'production preferences remain unchanged');
  const report = { passed: true, actualServer: 4575, onlyRealUser: 'gyj', installedBuiltins: expected.length, totalPets: before.pets.length, sharedAssetsRequireAuthentication: true, results };
  fs.writeFileSync(path.join(screenshots, 'acceptance.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
