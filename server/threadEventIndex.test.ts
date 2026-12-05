import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
it('reuses pagination metadata but invalidates it after append or cutoff changes',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'history-page-cache-'));
  vi.stubEnv('CODEX_THREAD_INDEX_DB',path.join(root,'index.sqlite'));vi.stubEnv('CODEX_WEB_CODEX_SESSION_ROOTS',root);vi.resetModules();
  try{
    const file=path.join(root,'source.jsonl');
    const message=(text:string)=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n';
    await fs.writeFile(file,JSON.stringify({type:'session_meta',payload:{id:'source'}})+'\n'+JSON.stringify({type:'turn_context',payload:{turn_id:'one'}})+'\n'+message('first')+message('second'));
    const {readIndexedThreadPage}=await import('./threadEventIndex.js');
    const cache:import('./threadEventIndex.js').ThreadPageReadCache={};
    const first=await readIndexedThreadPage(file,'source',{limit:1,readCache:cache});
    expect(first.history.totalItems).toBe(2);const counts=cache.totals,key=cache.key;
    await readIndexedThreadPage(file,'source',{limit:1,before:1,readCache:cache});expect(cache.totals).toBe(counts);
    const cutoff=(await fs.stat(file)).size;
    await fs.appendFile(file,message('third'));
    const next=await readIndexedThreadPage(file,'source',{limit:1,readCache:cache});expect(next.history.totalItems).toBe(3);expect(cache.key).not.toBe(key);
    const frozen=await readIndexedThreadPage(file,'source',{limit:1,maxEndOffset:cutoff,readCache:cache});expect(frozen.history.totalItems).toBe(2);
  }finally{vi.unstubAllEnvs();vi.resetModules();await fs.rm(root,{recursive:true,force:true});}
});

it('keeps fallback message IDs stable across page sizes and preserves repeated text',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'stable-history-id-'));
  vi.stubEnv('CODEX_THREAD_INDEX_DB',path.join(root,'index.sqlite'));vi.stubEnv('CODEX_WEB_CODEX_SESSION_ROOTS',root);vi.resetModules();
  try{
    const file=path.join(root,'source.jsonl');
    await fs.writeFile(file,[{type:'session_meta',payload:{id:'source'}},{type:'turn_context',payload:{turn_id:'same-turn'}},...Array.from({length:6},(_,i)=>({type:'response_item',payload:{type:'message',role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:'重复文字'}]}}))].map(r=>JSON.stringify(r)+'\n').join(''));
    const {readIndexedThreadPage}=await import('./threadEventIndex.js');
    const full=await readIndexedThreadPage(file,'source',{limit:20});
    const expected=(full.thread.turns as any[]).flatMap(t=>t.items).map(i=>i.id),actual:string[]=[];
    let before=0;for(let n=0;n<3;n++){const page=await readIndexedThreadPage(file,'source',{limit:2,before});actual.unshift(...(page.thread.turns as any[]).flatMap(t=>t.items).map(i=>i.id));before=page.history.nextBefore;}
    expect(actual).toEqual(expected);expect(new Set(actual).size).toBe(6);
  }finally{vi.unstubAllEnvs();vi.resetModules();await fs.rm(root,{recursive:true,force:true});}
});

it('uses the selected completed or stopped turn, not the branch creation time',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'branch-cutoff-'));
  vi.stubEnv('CODEX_THREAD_INDEX_DB',path.join(root,'index.sqlite'));vi.stubEnv('CODEX_WEB_CODEX_SESSION_ROOTS',root);vi.resetModules();
  try {
    const file=path.join(root,'rollout-source.jsonl');
    await fs.writeFile(file,[{type:'session_meta',payload:{id:'source'}},
      {type:'event_msg',timestamp:'2026-10-01T00:00:00Z',payload:{type:'task_started',turn_id:'old'}},
      {type:'event_msg',timestamp:'2026-10-01T01:00:00Z',payload:{type:'task_complete',turn_id:'old'}},
      {type:'event_msg',timestamp:'2026-10-01T03:00:00Z',payload:{type:'task_started',turn_id:'stopped'}},
      {type:'event_msg',timestamp:'2026-10-01T04:00:00Z',payload:{type:'turn_aborted',turn_id:'stopped'}},
      {type:'event_msg',timestamp:'2026-10-01T06:00:00Z',payload:{type:'task_started',turn_id:'unfinished'}},
      {type:'event_msg',timestamp:'2026-10-02T00:00:00Z',payload:{type:'task_started',turn_id:'new'}},
      {type:'event_msg',timestamp:'2026-10-02T01:00:00Z',payload:{type:'task_complete',turn_id:'new'}}].map(row=>JSON.stringify(row)).join('\n')+'\n');
    const {indexedBranchCutoffTime}=await import('./threadEventIndex.js');
    expect(await indexedBranchCutoffTime(file,'source','old')).toBe(Date.parse('2026-10-01T01:00:00Z'));
    expect(await indexedBranchCutoffTime(file,'source','stopped')).toBe(Date.parse('2026-10-01T04:00:00Z'));
    await expect(indexedBranchCutoffTime(file,'source','unfinished')).rejects.toThrow('分支轮次尚未结束');
    expect(await indexedBranchCutoffTime(file,'source')).toBe(Date.parse('2026-10-02T01:00:00Z'));
  } finally {vi.unstubAllEnvs();vi.resetModules();await fs.rm(root,{recursive:true,force:true});}
});

it("allows an already indexed thread to load while another thread waits on slow index IO", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-index-head-of-line-"));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root); vi.resetModules();
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { started = resolve; });
  let a: Promise<unknown> | undefined;
  try {
    const aFile = path.join(root, "slow.jsonl"), bFile = path.join(root, "ready.jsonl");
    const content = (id: string, text: string) => [
      { type: 'session_meta', payload: { id } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: id + '-turn' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }
    ].map(x => JSON.stringify(x)).join('\n') + '\n';
    await fs.writeFile(aFile, content('slow', 'slow fixture'));
    await fs.writeFile(bFile, content('ready', 'ready fixture'));
    const { readIndexedThreadPage } = await import('./threadEventIndex.js');
    await readIndexedThreadPage(bFile, 'ready', { limit: 10 });
    const originalStat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation((async (file: Parameters<typeof fs.stat>[0]) => {
      if (file === aFile) { started(); await wait; }
      return originalStat(file);
    }) as typeof fs.stat);
    a = readIndexedThreadPage(aFile, 'slow', { limit: 10 });
    await waiting;
    const ready = await Promise.race([
      readIndexedThreadPage(bFile, 'ready', { limit: 10 }).then(result => JSON.stringify(result.thread)),
      new Promise<string>((_, reject) => setTimeout(() => reject(Error('ready page was blocked by slow index')), 1500))
    ]);
    expect(ready).toContain('ready fixture');
  } finally {
    release(); await a?.catch(() => undefined); vi.restoreAllMocks(); vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 10000);

it("bounds pages by source bytes and preserves every older tool record and full output", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-index-bytes-"));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root); vi.resetModules();
  try {
    const file = path.join(root, "rollout-thread.jsonl");
    const rows: unknown[] = [
      { type: "session_meta", payload: { id: "thread" } },
      { type: "turn_context", payload: { turn_id: "turn" } }
    ];
    for (let i = 0; i < 6; i++) rows.push(
      { type: "response_item", payload: { type: "custom_tool_call", id: `call-${i}`, call_id: `call-${i}`, name: "exec", input: "run" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: `call-${i}`, output: `${i}:` + "x".repeat(2 * 1024 * 1024) } }
    );
    await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const before = await fs.stat(file);
    const { readIndexedThreadPage, readIndexedThreadItem } = await import("./threadEventIndex.js");
    let page = await readIndexedThreadPage(file, "thread", { limit: 128 });
    expect(page.history.returnedItems).toBeLessThan(6);
    expect(page.history.hasOlder).toBe(true);
    const ids: string[] = [];
    for (let count = 0; count < 10; count++) {
      const thread = page.thread as { turns: Array<{ items: Array<{ type: string; id: string }> }> };
      ids.push(...thread.turns.flatMap(turn => turn.items.filter(item => item.type === "toolCall").map(item => item.id)));
      if (!page.history.hasOlder) break;
      page = await readIndexedThreadPage(file, "thread", { limit: 128, cursor: page.history.nextCursor! });
    }
    expect([...new Set(ids)].sort()).toEqual(Array.from({ length: 6 }, (_, i) => `call-${i}`));
    const full = await readIndexedThreadItem(file, "thread", "call-0");
    expect(String(full?.aggregatedOutput).length).toBe(2 * 1024 * 1024 + 2);
    const empty = await readIndexedThreadPage(file, "thread", { limit: 128, before: 99999 });
    expect(empty.thread.turns).toEqual([]);
    expect((await fs.stat(file)).size).toBe(before.size);
  } finally { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); }
}, 30000);

it("restores the latest native collaboration mode when a page omits turn_context or displays older history", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-index-mode-"));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root); vi.resetModules();
  try {
    const file = path.join(root, "rollout-thread.jsonl");
    const lines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";
    const turn = (id: string, mode: string, text: string) => [
      { type: "event_msg", payload: { type: "task_started", turn_id: id } },
      { type: "turn_context", payload: { turn_id: id, collaboration_mode: { mode, settings: { developer_instructions: "private native instructions" } } } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "response" }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: id } }
    ];
    await fs.writeFile(file, lines([{ type: "session_meta", payload: { id: "thread" } }, ...turn("plan", "plan", "plan please")]));
    const { readIndexedThreadPage } = await import("./threadEventIndex.js");
    const planned = await readIndexedThreadPage(file, "thread", { limit: 1 });
    expect(planned.thread.collaborationMode).toBe("plan");
    expect(JSON.stringify(planned)).not.toContain("private native instructions");
    await fs.appendFile(file, lines(turn("default", "default", "implement please")));
    expect((await readIndexedThreadPage(file, "thread", { limit: 1 })).thread.collaborationMode).toBe("default");
    const older = await readIndexedThreadPage(file, "thread", { limit: 1, before: 2 });
    expect(older.thread.collaborationMode).toBe("default");
    expect(JSON.stringify(older)).toContain("plan");
  } finally { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); }
});

it("removes a rolled-back legacy turn from incremental and fresh history reads", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-index-rollback-"));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root);
  vi.resetModules();
  try {
    const file = path.join(root, "rollout-thread.jsonl");
    const turn = (id: string, text: string) => [
      { type: "event_msg", payload: { type: "task_started", turn_id: id } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: id } }
    ];
    const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    await fs.writeFile(file, lines([{ type: "session_meta", payload: { id: "thread", history_mode: "legacy" } }, ...turn("first", "keep me"), ...turn("wrong", "remove me")]));
    const { readIndexedThreadPage } = await import("./threadEventIndex.js");
    const { readThreadFromJsonl } = await import("./threadFallback.js");
    expect(JSON.stringify(await readIndexedThreadPage(file, "thread", { limit: 120 }))).toContain("remove me");
    await fs.appendFile(file, lines([{ type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }, ...turn("replacement", "corrected question")]));
    const page = await readIndexedThreadPage(file, "thread", { limit: 120 });
    expect(JSON.stringify(page)).not.toContain("remove me");
    expect(JSON.stringify(page)).toContain("corrected question");
    expect(page.history.totalItems).toBe(2);
    const fallback = await readThreadFromJsonl(file, "thread");
    expect(JSON.stringify(fallback)).not.toContain("remove me");
    expect(JSON.stringify(fallback)).toContain("corrected question");
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("loads a deferred parallel tool result by stable call id", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-index-tool-"));
  vi.stubEnv("CODEX_THREAD_INDEX_DB", path.join(root, "index.sqlite"));
  vi.stubEnv("CODEX_WEB_CODEX_SESSION_ROOTS", root);
  vi.resetModules();
  try {
    const filePath = path.join(root, "rollout-thread.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "thread" } },
      { type: "turn_context", payload: { turn_id: "turn" } },
      { type: "response_item", payload: { type: "custom_tool_call", id: "response-a", call_id: "call-a", name: "exec", input: "a()" } },
      { type: "response_item", payload: { type: "custom_tool_call", id: "response-b", call_id: "call-b", name: "exec", input: "b()" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", id: "out-b", call_id: "call-b", output: "output B" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", id: "out-a", call_id: "call-a", output: "output A" } }
    ];
    await fs.writeFile(filePath, records.map((payload, i) => JSON.stringify({ timestamp: new Date(1700000000000 + i * 1000).toISOString(), ...payload })).join("\n") + "\n");
    const { readIndexedThreadItem } = await import("./threadEventIndex.js");
    expect(await readIndexedThreadItem(filePath, "thread", "call-a")).toMatchObject({ id: "out-a", aggregatedOutput: "output A" });
    expect(await readIndexedThreadItem(filePath, "thread", "call-b")).toMatchObject({ id: "out-b", aggregatedOutput: "output B" });
    expect(await readIndexedThreadItem(filePath, "thread", "call-a", { preferCall: true })).toMatchObject({ id: "response-a", tool: "exec" });
    expect(await readIndexedThreadItem(filePath, "thread", "call-b", { preferCall: true })).toMatchObject({ id: "response-b", tool: "exec" });
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps the event loop responsive while a large conversation is indexed for the first time',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'big-index-loop-'));
  vi.stubEnv('CODEX_THREAD_INDEX_DB',path.join(root,'index.sqlite'));vi.stubEnv('CODEX_WEB_CODEX_SESSION_ROOTS',root);vi.resetModules();
  try{
    const file=path.join(root,'big.jsonl');
    const filler='lorem ipsum dolor sit amet consectetur '.repeat(30);
    const lines=[JSON.stringify({type:'session_meta',payload:{id:'big'}}),JSON.stringify({type:'turn_context',payload:{turn_id:'t1'}})];
    for(let i=0;i<12000;i++)lines.push(JSON.stringify({type:'response_item',payload:{type:'message',role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:`${i} ${filler}`}]}}));
    await fs.writeFile(file,lines.join('\n')+'\n');
    const {warmThreadIndex}=await import('./threadEventIndex.js');
    let last=performance.now(),worst=0;const timer=setInterval(()=>{const now=performance.now();worst=Math.max(worst,now-last);last=now;},2);
    const started=performance.now();await warmThreadIndex(file,'big');clearInterval(timer);
    console.log(`indexed 12000 records in ${Math.round(performance.now()-started)}ms; worst event-loop gap ${Math.round(worst)}ms`);
    // A request arriving during indexing must not wait behind more than a short slice of work.
    expect(worst).toBeLessThan(400);
  }finally{vi.unstubAllEnvs();vi.resetModules();await fs.rm(root,{recursive:true,force:true});}
},120000);
