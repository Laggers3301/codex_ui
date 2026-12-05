import assert from 'node:assert/strict';
import { chromium, webkit, expect } from '@playwright/test';

const origin = process.env.MOBILE_SHELL_ORIGIN ?? 'http://127.0.0.1:5218';
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const userId='mobile-shell-qa', projectId='33333333-3333-4333-8333-333333333333';
const project={id:projectId,name:'手机端预览',rootPath:'/fixture',userId,defaultModel:'gpt-6.1-sol',defaultReasoningEffort:'medium',defaultSandbox:'danger-full-access',defaultApprovalPolicy:'never'};
const threads=['active','idle'].map((key,index)=>({id:index?'22222222-2222-4222-8222-222222222222':'11111111-1111-4111-8111-111111111111',name:index?'公式与图片':'PhysPosterior · 手机预览',cwd:'/fixture',createdAt:1,updatedAt:1,
  configuredModel:'gpt-6.1-sol',configuredReasoningEffort:'medium',status:{type:index?'idle':'active'},turns:[{id:`turn-${key}`,status:index?'completed':'inProgress',items:[{id:`answer-${key}`,type:'agentMessage',text:index?'第二个会话内容':'这是手机端对话预览。\n\n消息、工具和排队继续复用同一条协议。\n\n'+Array.from({length:14},(_,i)=>`第 ${i+1} 段：向上阅读时保留位置，不因新的流式文字抢滚动。`).join('\n\n')}]}]}));
const browser=await (process.env.MOBILE_SHELL_BROWSER === 'webkit' ? webkit : chromium).launch({headless:true});
try {
  for(const width of process.env.MOBILE_SHELL_DESKTOP_ONLY === '1' ? [1280] : [375,390,1280]) {
    const context=await browser.newContext({viewport:{width,height:844},hasTouch:width<720,serviceWorkers:'block'});
    const page=await context.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    await page.addInitScript(({userId,projectId})=>{
      localStorage.setItem('codex-web-user-id',userId);localStorage.setItem(`codex-v2-project-${userId}`,projectId);
      window.mobileFixture={requests:[],queue:[],activeThread:'11111111-1111-4111-8111-111111111111',pending:null};
      class Socket extends EventTarget {
        static OPEN=1;static CONNECTING=0;static CLOSED=3;readyState=0;
        constructor(){super();window.mobileFixture.socket=this;setTimeout(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));this.emit({type:'hello',data:{liveState:this.snapshot(),turnProgress:[],pendingServerRequests:[]}});},20);}
        snapshot(){return{activeTurns:[{threadId:'11111111-1111-4111-8111-111111111111',turnId:'turn-active',status:'running',startedAt:new Date().toISOString()}],agentMessages:[],reasoningMessages:[],toolItems:[]};}
        emit(message){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}));}
        send(raw){const m=JSON.parse(raw),f=window.mobileFixture;f.requests.push(m.type);
          if(m.type==='transport.ping')this.emit({type:'transport.pong'});
          else if(m.type==='live.state')this.emit({type:'live.state',data:this.snapshot()});
          else if(m.type==='turn.queue.add')f.pending=m;
          else if(m.type==='turn.queue.list')this.emit({type:'ack',requestId:m.requestId,ok:true,data:{threadId:m.threadId,data:f.queue}});
          else if(m.requestId)this.emit({type:'ack',requestId:m.requestId,ok:true,data:{}});
        }
        close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
      }
      window.WebSocket=Socket;
    },{userId,projectId});
    await page.route('**/api/**',async route=>{
      const url=new URL(route.request().url()),path=url.pathname;let json={data:[]};
      if(path==='/api/users')json={data:[{id:userId,name:'预览用户'}],defaultUserId:userId,lockedToLoginUser:true};
      else if(path==='/api/projects')json={data:[project],projectRoot:'/fixture'};
      else if(path===`/api/projects/${projectId}/threads`)json={data:threads};
      else if(threads.some(t=>path===`/api/threads/${t.id}`))json={thread:threads.find(t=>path.endsWith(t.id)),history:{totalItems:1,returnedItems:1,before:0,hasOlder:false}};
      else if(path.endsWith('/execution-settings'))json={data:{sandbox:'danger-full-access',approvalPolicy:'never'}};
      else if(path.endsWith('/model-profile')&&route.request().method()==='PATCH')json={data:route.request().postDataJSON()};
      else if(path.endsWith('/context')||path.endsWith('/side-chat'))json={data:null};
      else if(path.endsWith('/branch-notice'))json={data:null};
      else if(path.endsWith('/subagents'))json={data:[],page:{total:0,activeCount:0,historyCount:0,hasMore:false}};
      else if(path==='/api/pets')json={pets:[],activePetId:null,visible:false,position:null};
      else if(path==='/api/codex/account-pool')json={data:{accounts:[]}};
      else if(path==='/api/codex/provider-quotas')json={data:{items:[],loading:false}};
      else if(path==='/api/models')json={data:[{id:'sol',label:'Sol',model:'gpt-6.1-sol',effort:'medium'},{id:'luna',label:'Luna',model:'gpt-6-luna',effort:'medium'}]};
      else if(path==='/api/remote-folders/catalog')json={ownerUserId:userId,data:{hosts:[],recent:[]}};
      await route.fulfill({json});
    });
    await page.goto(`${origin}/?${width<720?'':'mobile-ui=next&'}project=${projectId}&thread=11111111-1111-4111-8111-111111111111`);
    await page.getByText('这是手机端对话预览。',{exact:true}).waitFor({timeout:10000}).catch(async error=>{
      await page.screenshot({path:'/tmp/mobile-shell-preview-failure.png'});
      console.log(JSON.stringify({url:page.url(),errors,text:(await page.locator('body').innerText()).slice(0,1800),diagnostics:await page.evaluate(()=>localStorage.getItem(`codex-web-client-errors:v1:${localStorage.getItem('codex-web-user-id')}`)),geometry:await page.locator('.appShell,.workspace,.writingCanvas,.conversation,.conversationContent,.messages').evaluateAll(nodes=>nodes.map(n=>({class:n.className,rect:n.getBoundingClientRect().toJSON(),display:getComputedStyle(n).display})))}));throw error;
    });
    if(width>=720){
      assert.equal(await page.locator('.mobileUiHeader,.mobileComposerDock').count(),0);
      assert.equal(await page.locator('.conversation>.composer').count(),1);
      const readDesktop=()=>page.locator('.appShell,.topbar,.conversation>.composer,.composerRichInput,.composerSendActions .sendButton').evaluateAll(nodes=>nodes.map(n=>({class:n.className,rect:n.getBoundingClientRect().toJSON(),font:getComputedStyle(n).fontSize})));
      await page.evaluate(()=>document.fonts.ready);
      const withFlag=await readDesktop();
      await page.goto(`${origin}/?project=${projectId}&thread=11111111-1111-4111-8111-111111111111`);
      await page.getByText('这是手机端对话预览。',{exact:true}).waitFor();
      await page.evaluate(()=>document.fonts.ready);
      assert.deepEqual(await readDesktop(),withFlag,'Desktop geometry and typography must be identical with/without preview');
      console.log(JSON.stringify({width,desktopMarkupAndGeometryPreserved:true,errors,geometry:withFlag}));await context.close();continue;
    }
    await expect(page.locator('.threadList')).toHaveClass(/collapsed/).catch(async error=>{console.log(JSON.stringify({errors,diagnostics:await page.evaluate(()=>localStorage.getItem(`codex-web-client-errors:v1:${localStorage.getItem('codex-web-user-id')}`))}));throw error;});
    assert.equal(await page.locator('.mobileUiHeader').count(),1);
    assert.equal(new URL(page.url()).searchParams.has('mobile-ui'),false,'Ordinary phone entry must use the new shell without an opt-in URL');
    assert.equal(await page.locator('.v2ComposerPlus').count(),0,'Legacy DOM injection must not create phone buttons');
    const surface=page.locator('.mobileUiComposerSurface'),input=page.locator('.mobileUiComposerEditor .composerRichInput');
    const initial=await surface.boundingBox();assert(initial.height<=60,JSON.stringify(initial));
    await expect(page.locator('.messages')).toHaveCSS('background-color','rgb(0, 0, 0)');
    await page.evaluate(()=>{const v=Object.assign(new EventTarget(),{width:innerWidth,height:700,offsetTop:0,offsetLeft:0});Object.defineProperty(window,'visualViewport',{configurable:true,value:v});window.dispatchEvent(new Event('resize'));});
    await expect(page.locator('.mobileChatShell')).toHaveCSS('height','844px');
    const noKeyboardGeometry=await page.evaluate(()=>({
      innerHeight,visualHeight:visualViewport.height,
      shellBottom:document.querySelector('.mobileChatShell').getBoundingClientRect().bottom,
      composerBottom:document.querySelector('.mobileComposerDock').getBoundingClientRect().bottom,
      roots:['html','body','#root'].map(selector=>{const element=document.querySelector(selector),style=getComputedStyle(element),rect=element.getBoundingClientRect();return{selector,height:style.height,maxHeight:style.maxHeight,top:rect.top,bottom:rect.bottom};})
    }));
    assert.equal(noKeyboardGeometry.shellBottom,844);assert.equal(noKeyboardGeometry.composerBottom,844);
    for(const root of noKeyboardGeometry.roots){assert.equal(root.top,0,JSON.stringify(root));assert.equal(root.bottom,844,JSON.stringify(root));assert.equal(root.height,'844px',JSON.stringify(root));}
    console.log(JSON.stringify({width,noKeyboardGeometry}));
    await page.evaluate(()=>{Object.assign(window.visualViewport,{height:844});window.dispatchEvent(new Event('resize'));});
    const fade=await page.locator('.mobileUiHeader').evaluate(e=>{const s=getComputedStyle(e,'::before');return{pointer:s.pointerEvents,blur:s.backdropFilter,mask:s.maskImage};});
    assert.equal(fade.pointer,'none');assert.match(fade.blur,/blur\(14px\)/);assert.match(fade.mask,/linear-gradient/);
    await page.screenshot({path:'/tmp/mobile-shell-preview-idle.png'});
    await input.click();await input.fill('请检查下一步\n保留原始草稿');
    await expect(surface).toHaveAttribute('data-expanded','true');
    const draft=await input.evaluate(e=>e.editor.getMarkdown());
    await page.getByRole('button',{name:'会话设置',exact:true}).click();
    const modelSheet=page.getByRole('dialog',{name:'会话设置',exact:true});await modelSheet.waitFor();
    await expect(modelSheet).toHaveCSS('opacity','1');
    await expect(modelSheet.getByRole('combobox',{name:'模型',exact:true})).toBeDisabled();
    await page.screenshot({path:'/tmp/mobile-shell-preview-models.png'});
    await page.goBack();await expect(modelSheet).not.toBeVisible();
    assert.equal(await input.evaluate(e=>e.editor.getMarkdown()),draft);
    assert(!new URL(page.url()).pathname.includes('login'));
    await page.getByRole('button',{name:'添加文件和功能'}).click();
    const menu=page.getByRole('dialog',{name:'添加与操作'});await menu.waitFor();
    await expect(menu).toHaveCSS('opacity','1');
    await expect(menu.getByRole('button',{name:'技能与插件',exact:true})).toBeVisible();
    await page.screenshot({path:'/tmp/mobile-shell-preview-menu.png'});
    await menu.getByRole('button',{name:'工作区工具',exact:true}).click();
    await expect(menu.getByRole('button',{name:'浏览器',exact:true})).toBeVisible();
    await page.goBack();await expect(menu).toBeVisible();await expect(menu.getByRole('button',{name:'技能与插件',exact:true})).toBeVisible();
    await page.keyboard.press('Escape');await expect(menu).not.toBeVisible();
    assert(!await page.evaluate(()=>window.mobileFixture.requests.includes('turn.interrupt')),'Escape must dismiss UI, not stop the model');
    // The full editor is available from + without adding another toolbar module.
    await page.getByRole('button',{name:'添加文件和功能'}).click();
    await menu.getByRole('button',{name:'长文本输入',exact:true}).click();
    const longText=page.getByRole('dialog',{name:'长文本输入',exact:true});
    await expect(longText).toBeVisible();await expect(menu).not.toBeVisible();
    await expect(longText.getByRole('textbox',{name:'长文本内容',exact:true})).toBeFocused();
    assert.equal(await longText.getByRole('textbox',{name:'长文本内容',exact:true}).inputValue(),draft);
    await longText.getByRole('button',{name:'完成',exact:true}).click();
    await expect(longText).not.toBeVisible();
    assert.equal(await input.evaluate(e=>e.editor.getMarkdown()),draft);
    const controls=await page.locator('.mobileUiPlus,.mobileUiVoiceButton,.mobileUiSendButton').evaluateAll(nodes=>nodes.map(e=>{const r=e.getBoundingClientRect();return{width:r.width,height:r.height,cy:r.y+r.height/2};}));
    assert(controls.every(r=>r.width===44&&r.height===44&&Math.abs(r.cy-controls[0].cy)<1),JSON.stringify(controls));
    const sendDisc=await page.locator('.mobileUiSendButton').evaluate(e=>{const s=getComputedStyle(e,'::before');return{width:s.width,height:s.height};});
    assert.deepEqual(sendDisc,{width:'32px',height:'32px'});
    assert.equal(await page.locator('.mobileUiComposerToolbar .composerLongTextTrigger').count(),0);
    // A keyboard resize changes only shell geometry; the editor stays mounted.
    const editorId=await input.evaluate(e=>{e.dataset.fixtureEditor='same-instance';return e.dataset.fixtureEditor;});
    // Reading older content must not be pulled to the bottom by keyboard layout.
    await page.locator('.messages').evaluate(e=>{e.dispatchEvent(new WheelEvent('wheel',{deltaY:-400,bubbles:true}));e.scrollTop=90;e.dispatchEvent(new Event('scroll'));});
    const oldScroll=await page.locator('.messages').evaluate(e=>e.scrollTop);
    await input.click();
    await page.evaluate(()=>{const v=Object.assign(new EventTarget(),{width:innerWidth,height:480,offsetTop:30,offsetLeft:0});Object.defineProperty(window,'visualViewport',{configurable:true,value:v});window.dispatchEvent(new Event('resize'));});
    await expect(page.locator('.mobileChatShell')).toHaveCSS('height','480px');
    assert.equal(await input.getAttribute('data-fixture-editor'),editorId);
    assert.equal(await input.evaluate(e=>e.editor.getMarkdown()),draft);
    const newScroll=await page.locator('.messages').evaluate(e=>e.scrollTop);
    assert(Math.abs(newScroll-oldScroll)<2,`keyboard must not steal reading position: ${oldScroll} -> ${newScroll}`);
    const box=await surface.boundingBox();assert(box.y+box.height<=510,JSON.stringify(box));
    await page.screenshot({path:'/tmp/mobile-shell-preview-keyboard.png'});
    await page.locator('.mobileUiSendButton').click();
    const queued=page.getByRole('region',{name:'排队发送的消息',exact:true});await queued.waitFor();await expect(queued.locator('.mobileUiQueuedSteerButton')).toBeDisabled();
    await page.evaluate(()=>{const f=window.mobileFixture,m=f.pending;const q={id:'queue-accepted',input:[{type:'text',text:m.prompt}],clientUserMessageId:m.requestId};f.queue=[q];f.socket.emit({type:'ack',requestId:m.requestId,ok:true,data:{queuedSubmission:q}});});
    await expect(queued.locator('.mobileUiQueuedSteerButton')).toBeEnabled();
    assert.equal(await queued.locator('.accountUpdateIndicator').count(),0);
    await expect(queued.getByRole('button',{name:'移除第 1 条排队消息',exact:true})).toBeVisible();
    const queueFonts=await queued.locator('.mobileUiQueuedSubmissionLabel,.mobileUiQueuedSubmissionText,.mobileUiQueuedSteerButton').evaluateAll(nodes=>nodes.map(e=>getComputedStyle(e).fontSize));
    assert.deepEqual(queueFonts,['14px','14px','14px']);
    // Cached history stays in view across a simulated socket reconnect.
    await page.evaluate(()=>{const s=window.mobileFixture.socket;s.emit({type:'hello',data:{liveState:s.snapshot(),turnProgress:[],pendingServerRequests:[]}});});
    await expect(queued).toBeVisible();
    await page.evaluate(()=>{Object.assign(window.visualViewport,{height:844,offsetTop:0});window.dispatchEvent(new Event('resize'));});
    await expect(page.locator('.mobileChatShell')).toHaveCSS('height','844px');
    const jumpBox=await page.getByRole('button',{name:'回到底部',exact:true}).boundingBox(),queueBox=await queued.boundingBox();
    assert(jumpBox&&queueBox&&jumpBox.y+jumpBox.height<=queueBox.y,'Jump-to-bottom must stay above, not overlap the queue');
    await page.screenshot({path:'/tmp/mobile-shell-preview-queue.png'});
    await page.locator('.mobileComposerDock').screenshot({path:'/tmp/mobile-composer-refined-dark.png'});
    await page.getByRole('button',{name:'展开侧边栏',exact:true}).click();
    await page.locator('[data-thread-id="22222222-2222-4222-8222-222222222222"] .threadSelectButton').click();
    await page.getByText('第二个会话内容',{exact:true}).waitFor();
    await expect(page.locator('.threadList')).toHaveClass(/collapsed/);
    await input.click();await input.fill('切换模型时保留草稿');
    await page.getByRole('button',{name:'会话设置',exact:true}).click();
    const modelSelect=modelSheet.getByRole('combobox',{name:'模型',exact:true});await expect(modelSelect).toBeEnabled();
    await modelSelect.selectOption('gpt-6-luna');
    await expect(modelSelect).toHaveValue('gpt-6-luna');
    await modelSheet.getByRole('button',{name:'关闭会话设置',exact:true}).click();
    assert.equal(await input.evaluate(e=>e.editor.getMarkdown()),'切换模型时保留草稿');
    await page.evaluate(()=>{localStorage.setItem('codex-web-color-theme','light');});
    await page.reload();await page.locator('.messages .messageMarkdown').first().waitFor({timeout:10000}).catch(async error=>{
      await page.screenshot({path:'/tmp/mobile-shell-preview-reload-failure.png'});console.log(JSON.stringify({reloadUrl:page.url(),errors,body:(await page.locator('body').innerText()).slice(0,1500)}));throw error;
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme','light');
    await expect(page.locator('.messages')).toHaveCSS('background-color','rgb(255, 255, 255)');
    await expect(page.getByText('第二个会话内容',{exact:true})).toBeVisible();
    assert(!await page.evaluate(()=>window.mobileFixture.requests.some(t=>['turn.start','turn.resume','turn.interrupt'].includes(t))),'Restoring a view must not send or interrupt a model turn');
    await expect(page.locator('.threadList')).toHaveClass(/collapsed/);
    await page.screenshot({path:'/tmp/mobile-shell-preview-light.png'});
    await input.click();await input.fill('比较这两种方案，保留现有功能。');
    await page.screenshot({path:'/tmp/mobile-shell-preview-light-expanded.png'});
    await page.locator('.mobileComposerDock').screenshot({path:'/tmp/mobile-composer-refined-light.png'});
    await page.getByRole('button',{name:'会话设置',exact:true}).click();
    await expect(modelSheet).toHaveCSS('opacity','1');
    const tasks=modelSheet.locator('.conversationTasksTrigger');await tasks.hover();
    const hoverFill=await tasks.evaluate(e=>getComputedStyle(e).backgroundColor);
    const channels=hoverFill.match(/\d+(?:\.\d+)?/g)?.slice(0,3).map(Number);
    assert(channels&&Math.max(...channels)-Math.min(...channels)<=1,`Light hover must be neutral, got ${hoverFill}`);
    await page.screenshot({path:'/tmp/mobile-shell-preview-light-models.png'});
    await modelSheet.getByRole('button',{name:'关闭会话设置',exact:true}).click();
    await page.getByRole('button',{name:'展开侧边栏',exact:true}).click();
    await page.getByRole('button',{name:'在 手机端预览 新建对话',exact:true}).click();
    await expect(page.locator('.mobileUiTitle')).toHaveText('新对话');
    await page.reload();await expect(page.locator('.mobileUiTitle')).toHaveText('新对话');
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({width,defaultPhoneEntry:true,independentHeaderAndComposer:true,nativeSelectAndSwitch:true,backAndEscapeDismissOnly:true,nestedMenuBack:true,keyboardReadingPositionPreserved:true,keyboardDraftAndEditorPreserved:true,queueAckWithoutExtraWait:true,reconnectQueuePreserved:true,refreshViewOnly:true,deliberateNewChatPreserved:true,darkAndLight:true,errors}));
    await context.close();
  }
}finally{await browser.close();}
