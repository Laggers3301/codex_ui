import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Exercise the deployed application, never submit messages or mutate user data.
const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'output/qa/sidebar-motion');
const secret = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
const payload = Buffer.from(JSON.stringify({ u: 'gyj', exp: Date.now() + 600000 })).toString('base64url');
const cookie = payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
fs.mkdirSync(output, { recursive: true });
const browser = await chromium.launch({
  executablePath: '/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome',
  headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const results = [];

async function sampleToggle(page, reverse = false) {
  return page.evaluate(async reverse => {
    const frames = [];
    const sidebar = document.querySelector('.threadList');
    const toggle = document.querySelector('.v2SidebarToggle');
    const read = t => {
      const rect = sidebar.getBoundingClientRect();
      const dock = document.querySelector('.v2ProjectDock').getBoundingClientRect();
      const canvas = document.querySelector('.writingCanvas').getBoundingClientRect();
      frames.push({ t, width: rect.width, x: rect.x, y: rect.y, dockY: dock.y,
        canvasX: canvas.x, accountWidth: document.querySelector('.v2AccountDock').getBoundingClientRect().width,
        padding: parseFloat(getComputedStyle(document.querySelector('.topbar')).paddingLeft),
        labelOpacity: Number(getComputedStyle(document.querySelector('.v2PrimaryNav strong')).opacity),
        sidebarOpacity: Number(getComputedStyle(sidebar).opacity),
      });
    };
    read(-1);
    toggle.click();
    const start = performance.now();
    let reversed = false;
    await new Promise(resolve => {
      const frame = () => {
        const t = performance.now() - start;
        read(Math.round(t));
        if (reverse && !reversed && t >= 110) { toggle.click(); reversed = true; }
        if (t < 650) requestAnimationFrame(frame); else resolve();
      };
      requestAnimationFrame(frame);
    });
    return frames;
  }, reverse);
}

function assertContinuous(frames, key, expected, label) {
  const first = frames[0][key], last = frames.at(-1)[key];
  assert.ok(Math.abs(last - expected) < 1, `${label} ends in the correct position: ${last}`);
  assert.ok(frames.filter(frame => frame[key] > Math.min(first, last) + 2 && frame[key] < Math.max(first, last) - 2).length >= 3,
    `${label} has multiple intermediate positions, not an opacity-only jump`);
  const direction = Math.sign(last - first);
  for (let i = 1; i < frames.length; i++) {
    assert.ok((frames[i][key] - frames[i - 1][key]) * direction >= -1, `${label} moves without bouncing`);
  }
}

try {
  for (const mobile of [false, true]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 }, isMobile: mobile, hasTouch: mobile });
    await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true }]);
    await context.addInitScript(theme => {
      localStorage.setItem('codex-web-user-id', 'gyj');
      localStorage.setItem('codex-web-color-theme', theme);
      localStorage.setItem('codex-web-thread-list-collapsed', 'false');
      localStorage.setItem('codex-web-thread-list-width', '260');
    }, theme);
    const page = await context.newPage(), errors = [], writes = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', route => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) return route.continue();
      writes.push(route.request().method() + ' ' + new URL(route.request().url()).pathname);
      return route.abort();
    });
    await page.goto('http://127.0.0.1:4575', { waitUntil: 'domcontentloaded' });
    await page.locator('.v2SidebarToggle').waitFor();
    await page.locator('.v2WorkspaceGroup').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const id = `${mobile ? 'mobile' : 'desktop'}-${theme}`;
    await page.screenshot({ path: path.join(output, `${id}-expanded.png`) });
    const collapse = await sampleToggle(page);
    const geometry = mobile ? 'x' : 'width';
    assertContinuous(collapse, geometry, mobile ? -collapse[0].width * 1.05 : 56, `${id} collapse`);
    await page.screenshot({ path: path.join(output, `${id}-collapsed.png`) });
    const expand = await sampleToggle(page);
    assertContinuous(expand, geometry, mobile ? 0 : 260, `${id} expand`);
    for (const frame of [...collapse, ...expand]) {
      assert.ok(Math.abs(frame.y) < 1 && Math.abs(frame.dockY) < 1, 'sidebar and brand do not jump vertically');
      if (!mobile) {
        assert.ok(Math.abs(frame.canvasX - frame.width) < 1, 'conversation and sidebar animate in sync');
        assert.ok(Math.abs(frame.padding - frame.width - 16) < 1, 'topbar animates in sync');
        assert.ok(Math.abs(frame.accountWidth - frame.width) < 1, 'account dock animates in sync');
      }
    }
    const fadeKey = mobile ? 'sidebarOpacity' : 'labelOpacity';
    assert.ok(collapse.some(f => f[fadeKey] > .05 && f[fadeKey] < .95), 'exit fades');
    assert.ok(expand.some(f => f[fadeKey] > .05 && f[fadeKey] < .95), 'entry fades');
    const reversed = await sampleToggle(page, true);
    assert.ok(Math.abs(reversed.at(-1)[geometry] - (mobile ? 0 : 260)) < 1, 'rapid reverse restores');
    if (!mobile) {
      // Verify immediate drag feedback rather than a delayed width transition.
      const handle = await page.locator('.threadListResizeHandle').boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 90);
      await page.mouse.down();
      await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + 90);
      await page.waitForFunction(() => document.querySelector('.threadList').getBoundingClientRect().width === 320);
      assert.equal(await page.locator('.threadList').evaluate(el => getComputedStyle(el).transitionDuration), '0s');
      await page.mouse.up();
      assert.equal(await page.locator('body').evaluate(el => el.classList.contains('sidebarResizing')), false);
      // Freeze real CSS transitions midway for a visual geometry inspection.
      await page.evaluate(() => { document.querySelector('.v2SidebarToggle').click(); });
      await page.waitForFunction(() => document.querySelector('.threadList').getAnimations().some(a => a.transitionProperty === 'width'));
      await page.evaluate(() => {
        for (const a of document.getAnimations()) {
          if (a instanceof CSSTransition && ['width', 'grid-template-columns', 'padding-left', 'right', 'opacity', 'visibility', 'transform'].includes(a.transitionProperty)) { a.pause(); a.currentTime = 90; }
        }
      });
      await page.screenshot({ path: path.join(output, `${id}-mid-collapse.png`) });
      await page.evaluate(() => { for (const a of document.getAnimations()) if (a.playState === 'paused') a.finish(); });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await sampleToggle(page);
    assert.ok(reduced.every(f => f.t < 0 || f.t > 40 || Math.abs(f[geometry] - reduced.at(-1)[geometry]) < 1), 'reduced motion does not interpolate');
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    results.push({ id, collapse, expand, reversed, reduced, pageErrors: errors, productionWrites: writes });
    await context.close();
  }
  fs.writeFileSync(path.join(output, 'acceptance.json'), JSON.stringify({ passed: true, results }, null, 2));
  console.log(JSON.stringify({ passed: true, cases: results.map(r => r.id), checks: ['bidirectional geometry', 'fade', 'synchronized layout', 'rapid reversal', 'immediate drag', 'reduced motion', 'no writes or page errors'] }, null, 2));
} finally { await browser.close(); }
