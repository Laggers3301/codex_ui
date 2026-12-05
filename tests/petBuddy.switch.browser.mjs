import { launchPetTestBrowser } from './petTestBrowser.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const origin = 'http://127.0.0.1:4575';
const output = path.join(root, 'output/pets/official-desktop/qa');
const secret = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
const payload = Buffer.from(JSON.stringify({ u: 'gyj', exp: Date.now() + 600_000 })).toString('base64url');
const cookie = `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
const headers = { cookie: `codex_remote_session_4575=${cookie}` };
const before = await (await fetch(origin + '/api/pets', { headers })).json();
const milk = before.pets.find(pet => pet.name === 'MilkLoong');
const codex = before.pets.find(pet => pet.name === 'Codex');
const hoots = before.pets.find(pet => pet.name === 'Hoots');
const engine = process.env.PET_BROWSER_ENGINE === 'webkit' ? 'webkit' : 'chromium';
const browser = await launchPetTestBrowser(engine);
const results = [];
try {
  for (const scenario of [
    { name: 'desktop-dark', viewport: { width: 1440, height: 960 }, theme: 'dark', mobile: false, reducedMotion: 'no-preference' },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light', mobile: true, reducedMotion: 'no-preference' },
    { name: 'reduced-motion', viewport: { width: 1280, height: 800 }, theme: 'light', mobile: false, reducedMotion: 'reduce' },
  ]) {
    const context = await browser.newContext({ viewport: scenario.viewport, isMobile: scenario.mobile, hasTouch: scenario.mobile, reducedMotion: scenario.reducedMotion });
    await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
    await context.addInitScript(theme => {
      localStorage.setItem('codex-web-user-id', 'gyj'); localStorage.setItem('codex-web-color-theme', theme);
    }, scenario.theme);
    const page = await context.newPage();
    const errors = [], atlasRequests = [];
    page.on('pageerror', error => errors.push(error.message));
    let prefs = { ...before.prefs, activePetId: milk.id, visible: true };
    let releaseCodex;
    const codexBarrier = new Promise(resolve => { releaseCodex = resolve; });
    let rejectHoots = true;
    await page.route('**/api/pets', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...before, ...prefs, prefs }) }));
    for (const suffix of ['prefs', 'preferences']) await page.route(`**/api/pets/${suffix}`, route => {
      assert.equal(route.request().method(), 'PATCH');
      prefs = { ...prefs, ...route.request().postDataJSON() };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(prefs) });
    });
    await page.route('**/api/pets/*/spritesheet', async route => {
      const url = new URL(route.request().url()).pathname;
      atlasRequests.push(url);
      if (url === codex.spritesheetUrl) await codexBarrier;
      if (url === hoots.spritesheetUrl && rejectHoots) return route.fulfill({ status: 503, body: 'test-only temporary image failure' });
      const response = await route.fetch();
      return route.fulfill({ response });
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const stack = page.locator('.petSpriteStack');
    const waitForPet = id => page.waitForFunction(id => document.querySelector('.petSpriteStack')?.dataset.petId === id, id);
    await waitForPet(milk.id);
    await page.evaluate(() => window.dispatchEvent(new Event('codex:open-pets')));
    const picker = page.getByRole('dialog', { name: '选择宠物' });
    await picker.waitFor({ state: 'visible' });
    const choose = name => picker.getByRole('button', { name, exact: true });
    if (!scenario.mobile) {
      await choose('Codex').hover();
      await page.waitForTimeout(80);
      assert.equal(atlasRequests.filter(url => url === codex.spritesheetUrl).length, 1, 'hover begins background prefetch');
    }
    await choose('Codex').click();
    await page.waitForFunction(() => document.querySelector('.petSpriteStack')?.dataset.pending === 'true');
    assert.equal(await stack.getAttribute('data-pet-id'), milk.id, 'old pet remains while target is loading');
    const oldFrames = new Set();
    for (let frame = 0; frame < 4; frame++) {
      oldFrames.add(await stack.locator('canvas').evaluate(canvas => canvas.toDataURL()));
      await page.waitForTimeout(160);
    }
    if (scenario.reducedMotion !== 'reduce') assert.ok(oldFrames.size > 1, 'old pet continues animating during delayed load');
    assert.equal(atlasRequests.filter(url => url === codex.spritesheetUrl).length, 1, 'click reuses prefetch, not a second request');
    releaseCodex();
    await waitForPet(codex.id);
    if (scenario.reducedMotion !== 'reduce') {
      assert.equal(await stack.locator('.petSpriteLayer').count(), 2, 'both pets coexist during crossfade');
      const animations = await stack.locator('.petSpriteLayer').evaluateAll(elements => elements.map(element => ({ name: getComputedStyle(element).animationName, curve: getComputedStyle(element).animationTimingFunction })));
      assert.deepEqual(animations.map(item => item.name).sort(), ['petSwitchIn', 'petSwitchOut']);
      assert.ok(animations.every(item => item.curve.startsWith('cubic-bezier')));
    }
    await page.waitForTimeout(450);
    assert.equal(await stack.locator('.petSpriteLayer').count(), 1);
    assert.equal(await stack.locator('.petSpriteLayer').evaluate(element => getComputedStyle(element).opacity), '1', 'replacement is not left transparent');
    assert.equal(await page.locator('.petBuddyFloat').evaluate(element => getComputedStyle(element).opacity), '1');
    assert.ok(await stack.locator('canvas').evaluate(canvas => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value, index) => index % 4 === 3 && value > 0)), 'replacement canvas has visible pixels');
    // Returning to a recently shown pet must not wait for HTTP revalidation.
    const started = performance.now();
    await choose('MilkLoong').click();
    await waitForPet(milk.id);
    const cachedReturnMs = Math.round(performance.now() - started);
    assert.equal(atlasRequests.filter(url => url === milk.spritesheetUrl).length, 1, 'decoded cache eliminates a repeated atlas request');
    await page.waitForTimeout(450);
    // A failed candidate must neither erase the old pet nor poison retry.
    await choose('Hoots').click();
    await picker.locator('.petError').waitFor({ state: 'visible' });
    assert.equal(await stack.getAttribute('data-pet-id'), milk.id);
    rejectHoots = false;
    await choose('Hoots').click();
    await waitForPet(hoots.id);
    await page.waitForTimeout(450);
    assert.equal(await picker.locator('.petError').count(), 0);
    // Rapid changes must keep only the final selection, not a late old load.
    await choose('MilkLoong').click(); await choose('Codex').click(); await choose('MilkLoong').click();
    await waitForPet(milk.id); await page.waitForTimeout(500);
    assert.equal(await stack.locator('.petSpriteLayer').count(), 1);
    assert.equal(await stack.getAttribute('data-pet-id'), prefs.activePetId);
    await picker.getByRole('button', { name: '关闭', exact: true }).click();
    if (scenario.mobile) await page.getByRole('button', { name: '折叠侧边栏' }).click();
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(output, `${engine}-${scenario.name}-pet-switch.png`) });
    assert.deepEqual(errors, []);
    results.push({ scenario: scenario.name, oldPetKeptDuringLoad: true, oldAnimationFrames: oldFrames.size, singlePrefetchRequest: true, cachedReturnMs, repeatAtlasRequest: false, failurePreservesOld: true, sameSelectionRetryWorks: true, finalRapidSelectionCorrect: true, pageErrors: 0 });
    await context.close();
  }
  const after = await (await fetch(origin + '/api/pets', { headers })).json();
  assert.deepEqual(after.prefs, before.prefs, 'no production preference writes');
  const report = { passed: true, engine, actualProductionAtlasGETs: true, preferenceWritesPersisted: false, delaysAndOneFailureInjectedForRegression: true, results };
  fs.writeFileSync(path.join(output, `${engine}-switch-acceptance.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
