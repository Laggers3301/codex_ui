import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {WebSocket} from 'ws';
import {expect,it,vi} from 'vitest';
import type {CodexBridge} from './codexBridge.js';
import {ProjectStore} from './db.js';
import {attachSocketServer} from './socket.js';
import {createSessionCookie} from './auth.js';

async function fixture(name:string,env:Record<string,string>={}){
 const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 Object.assign(process.env,env);
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),name));
 const store=new ProjectStore(path.join(directory,'store.sqlite'));
 const project=store.createProject({name:'fixture',rootPath:directory});
 store.registerThreadOwner({threadId:'thread',userId:'admin',projectId:project.id,rootPath:directory});
 const bridge=Object.assign(new EventEmitter(),{getPendingServerRequests:()=>[],request:async()=>({data:[]})});
 const server=http.createServer(),wss=attachSocketServer(server,bridge as unknown as CodexBridge,store);
 for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const messages:any[]=[];let decoded=0;
 // The ws client offers permessage-deflate by default, as browsers do.
 const socket=new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/ws?agent_deltas=1`,{headers:{cookie:createSessionCookie('admin').split(';')[0]}});
 socket.on('message',raw=>{decoded+=(raw as Buffer).length;messages.push(JSON.parse(String(raw)));});
 await vi.waitFor(()=>expect(messages.some(m=>m.type==='hello')).toBe(true));
 const send=(method:string,extra:Record<string,unknown>={})=>bridge.emit('notification',{method,params:{threadId:'thread',turnId:'turn',...extra}});
 const close=async()=>{socket.terminate();wss.clients.forEach(s=>s.terminate());await new Promise<void>(r=>wss.close(()=>server.close(()=>r())));store.close();fs.rmSync(directory,{recursive:true,force:true});};
 return {store,socket,messages,send,close,decoded:()=>decoded,wire:()=>(socket as any)._socket.bytesRead as number};
}

// Deterministic, deliberately low-redundancy content so compression is not flattered.
function rng(seed:number){return()=>((seed=(seed*1103515245+12345)>>>0)/2**32);}
const words=['构建','配置','模块','依赖','缓存','测试','接口','路由','页面','数据','索引','分页','压缩','连接','重试','超时','完成','失败','检查','更新','版本','用户','会话','历史'];

// One streamed turn as a phone receives it: reasoning summary, a chatty command
// (one outputDelta per line), the growing turn diff and a long Chinese answer.
// Baseline before this change: 1.85 MB on the wire, 5,544 frames, ~230 ms of server time.
it('keeps the WebSocket bytes and frame count of a streamed turn small for a current client',async()=>{
 const f=await fixture('socket-mobile-traffic-');
 try{
  const random=rng(7),hex=()=>Math.floor(random()*2**32).toString(16).padStart(8,'0');
  const wire0=f.wire(),decoded0=f.decoded(),count0=f.messages.length;
  const started=performance.now();
  f.send('turn/started',{turn:{id:'turn'}});
  f.send('item/started',{item:{id:'reason',type:'reasoning',summary:[]}});
  for(let i=0;i<60;i++)f.send('item/reasoning/summaryTextDelta',{itemId:'reason',summaryIndex:0,delta:words[Math.floor(random()*words.length)]});
  f.send('item/completed',{item:{id:'reason',type:'reasoning',summary:[{text:'检查配置'}]}});
  const command=`cd /home/user/project && npm run build -- --verbose 2>&1 | tee build-${hex()}.log`;
  f.send('item/started',{item:{id:'cmd',type:'commandExecution',command,status:'inProgress'}});
  const lines:string[]=[];
  for(let i=0;i<1500;i++){
   const line=`${hex()}${hex()} ${words[Math.floor(random()*words.length)]} src/${hex()}/${hex()}.ts ${Math.floor(random()*900)}ms\n`;lines.push(line);
   f.send('item/commandExecution/outputDelta',{itemId:'cmd',delta:line});
   if(i%300===299)f.send('turn/diff/updated',{diff:lines.slice(0,i+1).map(l=>`+${l}`).join('')});
  }
  f.send('item/completed',{item:{id:'cmd',type:'commandExecution',command,status:'completed',exitCode:0,aggregatedOutput:lines.join('')}});
  f.send('item/started',{item:{id:'answer',type:'agentMessage',text:''}});
  const answer:string[]=[];
  for(let i=0;i<1200;i++){const delta=words[Math.floor(random()*words.length)]+(random()<0.1?'，':'');answer.push(delta);f.send('item/agentMessage/delta',{itemId:'answer',delta});}
  f.send('item/completed',{item:{id:'answer',type:'agentMessage',text:answer.join('')}});
  f.send('turn/completed',{turn:{id:'turn',status:'completed'}});
  const serverMs=performance.now()-started;
  await vi.waitFor(()=>expect(f.messages.some(m=>m.type==='codex.notification'&&m.data.method==='turn/completed')).toBe(true));
  await new Promise(r=>setTimeout(r,400));
  const received=f.messages.slice(count0),wire=f.wire()-wire0,decoded=f.decoded()-decoded0;
  const byType:Record<string,number>={};
  for(const m of received){const key=m.type==='codex.notification'?`raw ${m.data.method}`:m.type;byType[key]=(byType[key]??0)+1;}
  console.log(JSON.stringify({wireBytes:wire,decodedBytes:decoded,frames:received.length,serverMs:Math.round(serverMs),byType}));
  // Measured after this change: 0.22 MB on the wire, 4,045 frames (live.tool 1,502 -> 3), ~130 ms.
  expect(wire).toBeLessThan(decoded/4);
  expect(byType['live.tool']).toBeLessThanOrEqual(4);
  // Nothing visible is lost: the tool ends completed, nothing for it follows its completion or the turn end.
  const toolFrames=received.filter(m=>m.type==='live.tool'&&m.data.itemId==='cmd');
  expect(toolFrames.at(-1).data.completed).toBe(true);
  const turnEnd=received.findIndex(m=>m.type==='codex.notification'&&m.data.method==='turn/completed');
  expect(received.slice(turnEnd).some(m=>m.type==='live.tool')).toBe(false);
  expect(f.store.readTimelineItem('thread','cmd')).toMatchObject({completed:true});
  expect(String(f.store.readTimelineItem('thread','cmd')?.aggregatedOutput)).toContain(lines[1499].trim());
 }finally{await f.close();}
});

it('negotiates permessage-deflate by default and can be switched off without code changes',async()=>{
 const on=await fixture('socket-mobile-deflate-on-');
 try{expect(on.socket.extensions).toContain('permessage-deflate');}finally{await on.close();}
 const off=await fixture('socket-mobile-deflate-off-',{CODEX_WEB_WS_DEFLATE:'0'});
 try{expect(off.socket.extensions).toBe('');expect(off.messages.some(m=>m.type==='hello')).toBe(true);}finally{await off.close();}
});

it('still shows a slow command output at least every 250 ms and never sends a stale snapshot after completion',async()=>{
 const f=await fixture('socket-mobile-tool-cadence-');
 try{
  f.send('turn/started',{turn:{id:'turn'}});
  f.send('item/started',{item:{id:'cmd',type:'commandExecution',command:'make',status:'inProgress'}});
  for(let i=0;i<20;i++){f.send('item/commandExecution/outputDelta',{itemId:'cmd',delta:`line ${i}\n`});await new Promise(r=>setTimeout(r,50));}
  await new Promise(r=>setTimeout(r,300));
  const live=()=>f.messages.filter(m=>m.type==='live.tool'&&m.data.itemId==='cmd');
  // ~1 s of output: one started frame plus a handful of coalesced snapshots, ending on the newest chunk.
  expect(live().length).toBeGreaterThanOrEqual(3);expect(live().length).toBeLessThanOrEqual(7);
  expect(live().at(-1).data.output).toBe('line 19\n');
  f.send('item/commandExecution/outputDelta',{itemId:'cmd',delta:'late chunk\n'});
  f.send('item/completed',{item:{id:'cmd',type:'commandExecution',command:'make',status:'completed',aggregatedOutput:'all output'}});
  await new Promise(r=>setTimeout(r,400));
  expect(live().at(-1).data).toMatchObject({completed:true,output:'all output'});
  // The deferred snapshot is sent before the raw item/completed event, not after it.
  const rawCompleted=f.messages.findIndex(m=>m.type==='codex.notification'&&m.data.method==='item/completed');
  expect(f.messages.slice(rawCompleted).filter(m=>m.type==='live.tool').map(m=>m.data.completed)).toEqual([true]);
  expect(f.store.readTimelineItem('thread','cmd')).toMatchObject({completed:true,aggregatedOutput:'all output'});
 }finally{await f.close();}
});
