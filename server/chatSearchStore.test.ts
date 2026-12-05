import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The isolated worker deliberately uses native ESM, without a TS loader.
// @ts-expect-error Native ESM worker module
import { ChatSearchStore } from "./chatSearchStore.mjs";

let dir: string, source: DatabaseSync, search: InstanceType<typeof ChatSearchStore>;
const owner = (threadId: string, displayName: string | null = null) => ({ threadId, displayName, projectId: 'p', rootPath: '/', createdAt: '2026-01-01', updatedAt: '2026-01-01' });
function thread(id: string, messages: string[], kind = 'user') {
  source.prepare('INSERT INTO thread_files VALUES(?,?,?,?,?,?,?,?)').run(id, '/'+id, 1, 100, 100, 1, 1000, '{}');
  for (const [index, text] of messages.entries()) source.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run(id, index+1, `${id}-${index}`, 'turn-'+id, kind, text);
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-search-test-'));
  source = new DatabaseSync(path.join(dir, 'source.sqlite'));
  source.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE thread_files(thread_id TEXT PRIMARY KEY,file_path TEXT,inode INTEGER,size INTEGER,indexed_offset INTEGER,updated_at INTEGER,mtime_ms REAL,metadata_line TEXT);
    CREATE TABLE thread_records(thread_id TEXT,ordinal INTEGER,record_id TEXT,turn_id TEXT,kind TEXT,search_text TEXT,PRIMARY KEY(thread_id,ordinal));`);
  search = new ChatSearchStore(path.join(dir, 'source.sqlite'), path.join(dir, 'search.sqlite'));
});
afterEach(() => { search.close(); source.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('message-only chat search', () => {
  it('does not re-read the full (large metadata) row of threads whose version is unchanged', async () => {
    thread('a', ['alpha one']); thread('b', ['beta two']);
    await search.sync();
    const prepare = vi.spyOn((search as any).source, 'prepare');
    await search.sync();
    expect(prepare.mock.calls.some(([sql]) => /SELECT \* FROM thread_files/.test(String(sql)))).toBe(false);
    prepare.mockClear();
    // A real change still takes the full path and is indexed.
    source.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run('a', 2, 'a-1', 'turn-a', 'user', 'alpha later');
    source.prepare('UPDATE thread_files SET indexed_offset=indexed_offset+1, updated_at=updated_at+1 WHERE thread_id=?').run('a');
    await search.sync();
    expect(prepare.mock.calls.filter(([sql]) => /SELECT \* FROM thread_files/.test(String(sql)))).not.toHaveLength(0);
    expect(search.search([owner('a')], 'later').total).toBe(1);
    prepare.mockRestore();
  });
  it('releases source WAL read snapshots between search-index batches', async () => {
    thread('a', Array.from({length: 180}, (_, i) => `first ${i}`));
    thread('b', ['second']);
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const syncing = search.sync();
    const checkpoint = await new Promise<{log:number;checkpointed:number}>(resolve => setTimeout(() => {
      source.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run('a', 181, 'late', 'turn-a', 'user', 'later');
      resolve(source.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as {log:number;checkpointed:number});
    }, 0));
    await syncing;
    expect(checkpoint.log).toBeGreaterThan(0);
    expect(checkpoint.checkpointed).toBe(checkpoint.log);
  });
  it('saves progress with every batch, so an interrupted index resumes instead of starting over', async () => {
    thread('big', Array.from({ length: 200 }, (_, i) => `message ${i}`));
    const db = (search as any).db;
    const realExec = db.exec.bind(db);
    let begins = 0;
    db.exec = (sql: string) => { if (sql === 'BEGIN' && ++begins === 3) throw new Error('simulated crash'); return realExec(sql); };
    await expect(search.sync()).rejects.toThrow('simulated crash');
    db.exec = realExec;
    // Two full batches of 64 were committed together with their progress marker (-1: not finished).
    expect(db.prepare('SELECT last_ordinal, source_updated FROM threads WHERE thread_id=?').get('big')).toMatchObject({ last_ordinal: 128, source_updated: -1 });
    expect(db.prepare('SELECT count(*) AS n FROM documents').get().n).toBe(128);
    expect(search.search([owner('big')], 'message 100').total).toBe(1); // what is indexed is already searchable
    // The next pass reads the source from the saved position, not from the start.
    const starts: number[] = [];
    const source = (search as any).source, realPrepare = source.prepare.bind(source);
    source.prepare = (sql: string) => {
      const statement = realPrepare(sql);
      if (/FROM thread_records/.test(sql) && /LIMIT 64/.test(sql)) { const iterate = statement.iterate.bind(statement); statement.iterate = (...args: unknown[]) => { starts.push(Number(args[1])); return iterate(...args); }; }
      return statement;
    };
    await search.sync();
    source.prepare = realPrepare;
    expect(starts[0]).toBe(128);
    expect(db.prepare('SELECT count(*) AS n FROM documents').get().n).toBe(200);
    expect(db.prepare('SELECT last_ordinal, source_updated FROM threads WHERE thread_id=?').get('big')).toMatchObject({ last_ordinal: 200, source_updated: 1 });
    expect(search.search([owner('big')], 'message 199').total).toBe(1);
    // Finished and unchanged: the following pass skips it.
    starts.length = 0; source.prepare = (sql: string) => { const st = realPrepare(sql); if (/LIMIT 64/.test(sql)) starts.push(-1); return st; };
    await search.sync(); source.prepare = realPrepare;
    expect(starts).toEqual([]);
  });
  it('groups before pagination; a large thread cannot crowd out other threads', async () => {
    thread('long', Array.from({length:120}, () => 'Markdown result'));
    thread('short', ['Markdown other']);
    await search.sync();
    const result = search.search([owner('long'),owner('short')], 'Markdown', { limit: 1 });
    expect(result.total).toBe(2);
    expect(result.nextOffset).toBe(1);
    const all = search.search([owner('long'),owner('short')], 'Markdown').data;
    expect(all.find((r: {id:string}) => r.id === 'long').searchHitCount).toBe(120);
    expect(all.find((r: {id:string}) => r.id === 'long').searchMatches).toHaveLength(3);
    const hits = search.searchThreadHits('long', 'Markdown');
    expect(hits.total).toBe(120);
    expect(hits.data).toHaveLength(120);
    expect(hits.data[0].itemId).toBe('long-0');
    expect(hits.data[119].itemId).toBe('long-119');
  });
  it('searches literal Chinese short terms, punctuation, emoji and case without LIKE wildcards', async () => {
    thread('a', ['渐变 中文 额度 100% enabled:false a_b 😀好 Markdown']);
    thread('b', ['1000 aXb 工具']);
    await search.sync();
    for (const q of ['渐','渐变','额度','%','_','😀','😀好','markdown','enabled:false']) {
      expect(search.search([owner('a'),owner('b')], q).data.map((r: {id:string}) => r.id)).toEqual(['a']);
      expect(search.searchThreadHits('a', q).data).toHaveLength(1);
    }
  });
  it('filters by server-owned thread IDs, excludes tools, and includes custom titles', async () => {
    thread('mine', ['plain']); thread('secret', ['secret']); thread('tool', ['secret'], 'tool');
    await search.sync();
    expect(search.search([owner('mine'), owner('tool')], 'secret').total).toBe(0);
    const titled = search.search([owner('mine','标题测试')], '标题').data[0];
    expect(titled.id).toBe('mine'); expect(titled.searchMatch).toBeUndefined();
    expect(search.search([], 'secret')).toMatchObject({ data: [], total: 0, nextOffset: null });
  });
  it('syncs append, rewrite, delete, and persisted restart without duplicate FTS rows', async () => {
    thread('a', ['old']); await search.sync();
    source.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run('a',2,'new','turn-a','agent','新增');
    source.exec("UPDATE thread_files SET indexed_offset=200,updated_at=2 WHERE thread_id='a'");
    await search.sync(); expect(search.search([owner('a')],'新增').total).toBe(1);
    search.close(); search = new ChatSearchStore(path.join(dir,'source.sqlite'),path.join(dir,'search.sqlite'));
    await search.sync(); expect(search.search([owner('a')],'新增').data[0].searchHitCount).toBe(1);
    source.exec("UPDATE thread_records SET search_text='替换',record_id='changed' WHERE thread_id='a' AND ordinal=2; UPDATE thread_files SET updated_at=3 WHERE thread_id='a'");
    await search.sync(); expect(search.search([owner('a')],'新增').total).toBe(0);
    expect(search.search([owner('a')],'替换').total).toBe(1);
    source.exec("DELETE FROM thread_files WHERE thread_id='a'");
    await search.sync(); expect(search.search([owner('a')],'替换').total).toBe(0);
  });
  it('invalidates an in-place rewrite even when message IDs and inode are unchanged', async () => {
    source.exec('ALTER TABLE thread_files ADD COLUMN index_generation INTEGER DEFAULT 0');
    source.prepare('INSERT INTO thread_files(thread_id,file_path,inode,size,indexed_offset,updated_at,mtime_ms,metadata_line) VALUES(?,?,?,?,?,?,?,?)').run('same', '/same', 1, 100, 100, 1, 1000, '{}');
    source.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run('same',1,'stable-id','turn','user','旧内容');
    await search.sync();
    source.exec("UPDATE thread_records SET search_text='重写的新内容'; UPDATE thread_files SET indexed_offset=200,updated_at=2,index_generation=1");
    await search.sync();
    expect(search.search([owner('same')],'旧内容').total).toBe(0);
    expect(search.search([owner('same')],'新内容').total).toBe(1);
  });
});
