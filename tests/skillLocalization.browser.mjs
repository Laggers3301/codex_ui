import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

// Read production skills and render the deployed UI; do not send model messages
// or write real user preferences. Cookies stay in memory and are never logged.
const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'output/qa/plugin-localization');
const origin = 'http://127.0.0.1:4575';
const secret = fs.readFileSync(path.join(root, 'data/auth/session-secret'), 'utf8').trim();
const payload = Buffer.from(JSON.stringify({ u: 'gyj', exp: Date.now() + 600000 })).toString('base64url');
const cookie = payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
const response = await fetch(origin + '/api/codex/skills', {
  headers: { cookie: 'codex_remote_session_4575=' + cookie },
});
assert.equal(response.status, 200);
const skills = (await response.json()).data.filter(skill => skill.enabled);
assert.ok(skills.length > 0);
fs.mkdirSync(output, { recursive: true });
const browser = await chromium.launch({
  executablePath: '/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome',
  headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const results = [];
try {
  for (const mobile of [false, true]) {
    for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 },
        isMobile: mobile, hasTouch: mobile,
      });
      await context.addCookies([{ name: 'codex_remote_session_4575', value: cookie, domain: '127.0.0.1', path: '/', httpOnly: true }]);
      await context.addInitScript(theme => {
        localStorage.setItem('codex-web-user-id', 'gyj');
        localStorage.setItem('codex-web-color-theme', theme);
      }, theme);
      const page = await context.newPage(), errors = [], writes = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/**', route => {
        const request = route.request();
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
          writes.push({ method: request.method(), path: new URL(request.url()).pathname });
          return route.abort();
        }
        return route.continue();
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '插件', exact: true }).click();
      const picker = page.getByRole('dialog', { name: '选择 Codex 技能', exact: true });
      await picker.waitFor();
      await page.waitForFunction(count => document.querySelectorAll('.skillPickerItem').length >= count, skills.length);
      const copy = await page.locator('.skillPickerCopy').evaluateAll(items => items.map(item => ({
        name: item.querySelector('strong')?.textContent,
        description: item.querySelector('small')?.textContent,
      })));
      for (const item of copy) {
        assert.match(item.name, /[\u4e00-\u9fff]/, 'all installed names have Chinese display text');
        assert.match(item.description, /[\u4e00-\u9fff]/, 'all installed descriptions have Chinese display text');
      }
      const bounds = await picker.boundingBox(), viewport = page.viewportSize();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1);
      await page.screenshot({ path: path.join(output, (mobile ? 'mobile' : 'desktop') + '-' + theme + '.png') });
      const search = picker.getByPlaceholder('搜索技能名称或用途');
      await search.fill('google-docs');
      await page.waitForFunction(() => document.querySelectorAll('.skillPickerItem').length === 1);
      assert.equal(await page.locator('.skillPickerCopy strong').innerText(), 'Google 文档');
      await search.fill('插件管理');
      await page.waitForFunction(() => document.querySelectorAll('.skillPickerItem').length === 1);
      assert.equal(await page.locator('.skillPickerCopy strong').innerText(), '插件管理');
      await page.locator('.skillPickerItem').click();
      await picker.getByRole('button', { name: '完成', exact: true }).click();
      await page.locator('.skillPickerScrim').waitFor({ state: 'detached' });
      assert.equal(await page.locator('.selectedSkillChip').innerText(), '插件管理');
      if (mobile) await page.getByRole('button', { name: '折叠侧边栏', exact: true }).click();
      const editor = page.locator('.composerRichInput').last();
      await editor.fill('/页面写作');
      const menu = page.getByRole('listbox', { name: '命令建议' });
      await menu.waitFor();
      const option = menu.getByRole('option');
      assert.equal(await option.count(), 1);
      assert.equal(await option.locator('strong').innerText(), '页面写作');
      assert.match(await option.locator('small').innerText(), /创建和编辑页面/);
      // The original invocation ID remains unchanged despite Chinese labels.
      assert.equal(await option.locator('em').innerText(), '$pages:write-page');
      await option.click();
      assert.deepEqual(await page.locator('.selectedSkillChip span').allTextContents(), ['插件管理', '页面写作']);
      await editor.fill('');
      assert.deepEqual(errors, []);
      assert.deepEqual(writes, []);
      results.push({ mobile, theme, localizedSkills: copy.length, chineseSearch: true, originalIdSearch: true, slashSuggestion: true, selectedChips: true, pageErrors: 0, productionWrites: 0 });
      await context.close();
    }
  }
  const report = { passed: true, actualProductionSkillsAPI: true, results };
  fs.writeFileSync(path.join(output, 'acceptance.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
