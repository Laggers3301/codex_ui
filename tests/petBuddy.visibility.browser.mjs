import { launchPetTestBrowser } from './petTestBrowser.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..'), origin = 'http://127.0.0.1:4575';
const secret = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
const p = Buffer.from(JSON.stringify({ u: 'gyj', exp: Date.now() + 600000 })).toString('base64url');
const cookie = `${p}.${crypto.createHmac('sha256', secret).update(p).digest('base64url')}`;
const before = await (await fetch(origin + '/api/pets', { headers: { cookie: `codex_remote_session_4575=${cookie}` } })).json();
const milk = before.pets.find(pet => pet.name === 'MilkLoong'), codex = before.pets.find(pet => pet.name === 'Codex');
const engine = process.env.PET_BROWSER_ENGINE === 'webkit' ? 'webkit' : 'chromium';
const browser = await launchPetTestBrowser(engine);
const results = [];
try {
  for (const mobile of [true, false]) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 }, isMobile: mobile, hasTouch: mobile });
    await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true }]);
    await context.addInitScript(() => { localStorage.setItem('codex-web-user-id', 'gyj'); localStorage.setItem('codex-web-color-theme', 'dark'); });
    const page = await context.newPage(), errors = [], patches = [];
    page.on('pageerror', error => errors.push(error.message));
    let prefs = { ...before.prefs, activePetId: milk.id, visible: false }, failNext = false;
    await page.route('**/api/pets', route => route.fulfill({ json: { ...before, ...prefs, prefs } }));
    await page.route('**/api/pets/prefs', route => {
      const patch = route.request().postDataJSON(); patches.push(patch);
      if (failNext) { failNext = false; return route.fulfill({ status: 503, json: { error: 'test-only interrupted preference save' } }); }
      prefs = { ...prefs, ...patch };
      // Match the deployed backend exactly: flat preference fields, not {prefs}.
      return route.fulfill({ json: prefs });
    });
    const open = async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('codex:open-pets')));
      await page.getByRole('dialog', { name: '选择宠物' }).waitFor();
    };
    const waitForPet = id => page.waitForFunction(id => document.querySelector('.petSpriteStack')?.dataset.petId === id, id);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.locator('.v2AccountTrigger').waitFor({ state: 'attached' });
    await open();
    await page.getByRole('button', { name: '显示宠物', exact: true }).click();
    await waitForPet(milk.id); await page.waitForTimeout(500);
    await open(); failNext = true;
    await page.getByRole('button', { name: 'Codex', exact: true }).click();
    await page.locator('.petError').waitFor({ state: 'visible' });
    await page.waitForTimeout(600);
    assert.equal(await page.locator('.petBuddyFloat').count(), 1, 'failed switch must retain the last successfully shown MilkLoong');
    await waitForPet(milk.id);
    assert.equal(await page.locator('.petBuddyFloat').evaluate(element => getComputedStyle(element).opacity), '1');
    // Another device's stale hidden state must not silently override this
    // device's explicit visibility intent during a selection-only action.
    prefs = { ...prefs, visible: false };
    await page.getByRole('button', { name: 'Codex', exact: true }).click();
    await waitForPet(codex.id); await page.waitForTimeout(600);
    assert.equal(patches.at(-1).visible, true, 'selection persists the currently visible state atomically');
    assert.equal(await page.locator('.petBuddyFloat').count(), 1);
    // Match the user's touch path: close by tapping the backdrop, not the X.
    const outside = await page.locator('.petPicker').boundingBox();
    // Stay well outside the card: mobile browsers adjust touch hits near an
    // interactive element's edge, even if elementFromPoint sees the scrim.
    const closePoint = { x: (await page.viewportSize()).width / 2, y: Math.max(20, outside.y - 45) };
    if (mobile) await page.touchscreen.tap(closePoint.x, closePoint.y);
    else await page.mouse.click(closePoint.x, closePoint.y);
    await page.waitForTimeout(400);
    await page.locator('.petPickerScrim').waitFor({ state: 'detached', timeout: 2000 });
    assert.equal(await page.locator('.petBuddyFloat').count(), 1, 'backdrop tap does not hide the pet');
    assert.equal(prefs.visible, true, 'backdrop close does not persist a hidden state');
    if (mobile) await page.getByRole('button', { name: '折叠侧边栏' }).click();
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(root, `output/pets/official-desktop/qa/${engine}-${mobile ? 'mobile' : 'desktop'}-codex-visible.png`) });
    assert.deepEqual(errors, []);
    results.push({ mobile, flatResponseRollbackPreservesVisibility: true, staleHiddenStateDoesNotOverrideSwitch: true, codexRemainsVisibleAfterBackdropTap: true, pageErrors: 0 });
    await context.close();
  }
  const after = await (await fetch(origin + '/api/pets', { headers: { cookie: `codex_remote_session_4575=${cookie}` } })).json();
  assert.deepEqual(after.prefs, before.prefs);
  const report = { passed: true, engine, actualAtlasGETs: true, productionPreferencesUnchanged: true, results };
  fs.writeFileSync(path.join(root, `output/pets/official-desktop/qa/${engine}-visibility-acceptance.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
