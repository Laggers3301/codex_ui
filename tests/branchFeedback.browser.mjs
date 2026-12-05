import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root=path.resolve(import.meta.dirname,'..');
const output=path.join(root,'output/qa/branch-feedback');fs.mkdirSync(output,{recursive:true});
const payload=Buffer.from(JSON.stringify({u:'gyj',exp:Date.now()+600000})).toString('base64url');
const cookie=payload+'.'+crypto.createHmac('sha256',fs.readFileSync(path.join(root,'data/auth/session-secret'),'utf8').trim()).update(payload).digest('base64url');
const browser=await chromium.launch({executablePath:'/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const results=[];
try {
 for(const theme of ['light','dark']) {
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addCookies([{name:'codex_remote_session_4575',value:cookie,domain:'127.0.0.1',path:'/',httpOnly:true}]);
  await context.addInitScript(theme=>{localStorage.setItem('codex-web-color-theme',theme);localStorage.setItem('codex-web-user-id','gyj');localStorage.setItem('codex-web-thread-list-collapsed','false');},theme);
  const page=await context.newPage();const errors=[];let intercepted=0;let release;
  const hold=new Promise(resolve=>release=resolve);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/**',async route=>{
    if(['GET','HEAD','OPTIONS'].includes(route.request().method()))return route.continue();
    if(new URL(route.request().url()).pathname.endsWith('/branch')) {
      intercepted++;await hold;
      return route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'验收模拟：请求已结束，未创建真实分支。'})});
    }
    return route.abort();
  });
  await page.goto('http://127.0.0.1:4575/?project=42e05b53-4f4b-4515-8897-6a1e86bb4954&thread=01a0ceba-b94f-7060-92c6-07d7640f8cc4',{waitUntil:'domcontentloaded'});
  const button=page.getByRole('button',{name:'从此回答直接创建新会话',exact:true}).last();
  await button.waitFor({timeout:30000});await button.scrollIntoViewIfNeeded();await button.click();
  await page.locator('.branchCreatingSpinner').waitFor();
  assert.equal(await button.isDisabled(),true);
  assert.equal(await page.locator('.branchCreatingSpinner').count(),1);
  assert.equal(await page.locator('.branchCreatingSpinner').evaluate(el=>getComputedStyle(el).animationName),'v2-thread-spin');
  await page.screenshot({path:path.join(output,`${theme}-pending.png`)});
  release();
  await page.waitForFunction(()=>!document.querySelector('.branchCreatingSpinner'));
  assert.equal(await button.isDisabled(),false);assert.equal(intercepted,1);assert.deepEqual(errors,[]);
  results.push({theme,spinner:true,singleRequest:true,releasedOnError:true,productionWrites:0,pageErrors:errors});
  await context.close();
 }
 fs.writeFileSync(path.join(output,'acceptance.json'),JSON.stringify({passed:true,results},null,2));
 console.log(JSON.stringify({passed:true,results}));
}finally{await browser.close();}
