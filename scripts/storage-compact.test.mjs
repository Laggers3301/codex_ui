import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { compactThreadEvents, compactSessionMetaLine } from './compact-thread-events.mjs';
import { rebuildChatSearch } from './rebuild-chat-search.mjs';
import { ChatSearchStore, shortTokens } from '../server/chatSearchStore.mjs';

const quiet = () => undefined;
// node:sqlite rows have a null prototype; compare them as plain data.
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'storage-compact-test-'));

// The production thread-events schema, including the column added later by ALTER TABLE.
function legacyThreadEvents(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE thread_files (thread_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, inode INTEGER NOT NULL, size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL, indexed_offset INTEGER NOT NULL, current_turn_id TEXT, metadata_line TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER, PRIMARY KEY (thread_id, turn_id));
    CREATE TABLE thread_records (thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, record_id TEXT NOT NULL, turn_id TEXT NOT NULL, kind TEXT NOT NULL,
      call_id TEXT, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, search_text TEXT NOT NULL, PRIMARY KEY (thread_id, ordinal), UNIQUE (thread_id, record_id));
    CREATE INDEX thread_records_call_idx ON thread_records(thread_id, call_id);
    CREATE INDEX thread_records_turn_idx ON thread_records(thread_id, turn_id, ordinal);
    CREATE INDEX thread_records_offset_idx ON thread_records(thread_id, start_offset, end_offset, ordinal);
    ALTER TABLE thread_files ADD COLUMN index_generation INTEGER NOT NULL DEFAULT 0;`);
  const kinds = ['user', 'agent', 'tool', 'reasoning', 'tool-output', 'image'];
  for (let t = 0; t < 12; t++) {
    const id = `thread-${t}`;
    const meta = JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id, timestamp: `2026-12-0${t % 9 + 1}T00:00:00Z`, cwd: '/w', base_instructions: { text: 'p'.repeat(5000) } } });
    db.prepare('INSERT INTO thread_files VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, `/s/${id}.jsonl`, 100 + t, 1000 * t, 1.5 * t, 1000 * t, 'turn', t === 3 ? '{"type":"session_meta","payload":{"id":"x"}}' : meta, 17 + t, t % 4);
    for (let o = 1; o <= 30 + t * 7; o++) {
      const kind = kinds[o % kinds.length];
      db.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?,?,?,?)').run(id, o, `${id}-r${o}`, `turn-${Math.floor(o / 10)}`, kind,
        kind === 'tool' ? `call-${o}` : null, o * 10, o * 10 + 9, `${kind} text ${o} 中文 ${'x'.repeat(o % 5 * 900)}`);
    }
    for (let turn = 0; turn < 4; turn++) db.prepare('INSERT INTO thread_turns VALUES(?,?,?,?)').run(id, `turn-${turn}`, turn * 100, turn === 3 ? null : turn * 100 + 99);
  }
  // Holes like the production file: delete and rewrite one thread.
  db.exec("DELETE FROM thread_records WHERE thread_id='thread-5'");
  return db;
}

test('compacts thread-events into an identical-schema INCREMENTAL file without non-message text', () => {
  const dir = temp();
  try {
    const sourceFile = path.join(dir, 'thread-events.sqlite'), targetFile = path.join(dir, 'out', 'thread-events.sqlite');
    const source = legacyThreadEvents(sourceFile);
    const report = compactThreadEvents(sourceFile, targetFile, { log: quiet, batch: 50 });
    assert.equal(report.quickCheck, 'ok');
    for (const table of ['thread_files', 'thread_turns', 'thread_records']) assert.equal(report.tables[table].target, report.tables[table].source);
    assert.ok(report.samples.threads >= 10);
    assert.equal(fs.existsSync(targetFile + '.building'), false);
    const target = new DatabaseSync(targetFile, { readOnly: true });
    try {
      same(target.prepare('PRAGMA auto_vacuum').get(), { auto_vacuum: 2 });
      same(target.prepare('PRAGMA journal_mode').get(), { journal_mode: 'wal' });
      const schema = db => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
      same(schema(target), schema(source));
      const rows = sql => target.prepare(sql).all();
      same(rows("SELECT DISTINCT kind FROM thread_records WHERE search_text<>'' ORDER BY kind").map(r => r.kind), ['agent', 'user']);
      const columns = 'thread_id, ordinal, record_id, turn_id, kind, call_id, start_offset, end_offset';
      same(rows(`SELECT ${columns} FROM thread_records ORDER BY thread_id, ordinal`), source.prepare(`SELECT ${columns} FROM thread_records ORDER BY thread_id, ordinal`).all());
      same(rows("SELECT search_text FROM thread_records WHERE kind IN ('user','agent') ORDER BY thread_id, ordinal"),
        source.prepare("SELECT search_text FROM thread_records WHERE kind IN ('user','agent') ORDER BY thread_id, ordinal").all());
      const meta = JSON.parse(target.prepare("SELECT metadata_line FROM thread_files WHERE thread_id='thread-1'").get().metadata_line);
      same(meta, { timestamp: 't', type: 'session_meta', payload: { id: 'thread-1', timestamp: '2026-12-02T00:00:00Z', cwd: '/w' } });
      assert.equal(target.prepare("SELECT metadata_line FROM thread_files WHERE thread_id='thread-3'").get().metadata_line, '{"type":"session_meta","payload":{"id":"x"}}');
      same(rows('SELECT thread_id, inode, size, indexed_offset, updated_at, index_generation FROM thread_files ORDER BY thread_id'),
        source.prepare('SELECT thread_id, inode, size, indexed_offset, updated_at, index_generation FROM thread_files ORDER BY thread_id').all());
    } finally { target.close(); }
    assert.throws(() => compactThreadEvents(sourceFile, targetFile, { log: quiet }), /exists/);
    assert.equal(compactThreadEvents(sourceFile, targetFile, { log: quiet, force: true }).quickCheck, 'ok');
    source.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('compactSessionMetaLine keeps everything but base_instructions', () => {
  assert.equal(compactSessionMetaLine('{"type":"session_meta","payload":{"id":"a"}}'), '{"type":"session_meta","payload":{"id":"a"}}');
  assert.equal(compactSessionMetaLine('{"payload":{"id":"a","base_instructions":{"text":"x"},"cwd":"/"}}'), '{"payload":{"id":"a","cwd":"/"}}');
  assert.equal(compactSessionMetaLine('broken "base_instructions"'), 'broken "base_instructions"');
  assert.equal(compactSessionMetaLine(null), null);
});

// The original chat-search layout, populated the way the worker did, with deletions and reused ids.
function legacyChatSearch(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE documents (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      record_id TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL, folded TEXT NOT NULL, UNIQUE(thread_id, ordinal));
    CREATE VIRTUAL TABLE messages_fts USING fts5(folded, tokenize='trigram');
    CREATE VIRTUAL TABLE short_fts USING fts5(tokens, tokenize='unicode61');
    CREATE TABLE threads (thread_id TEXT PRIMARY KEY, inode INTEGER, file_path TEXT, source_size INTEGER,
      source_updated INTEGER, last_ordinal INTEGER, last_record_id TEXT, preview TEXT NOT NULL DEFAULT '', created_at REAL, updated_at REAL);
    ALTER TABLE threads ADD COLUMN source_generation INTEGER NOT NULL DEFAULT 0;`);
  const words = ['SQLite 数据库', '内存泄漏 why', 'npm install 报错', 'docker compose up', '端口 4576 超时', 'Go 语言', '猫和鹅', '100% done', '"quoted" text', 'console.log(x)'];
  const add = (thread, ordinal, text) => {
    const folded = text.toLowerCase();
    const { lastInsertRowid: id } = db.prepare('INSERT INTO documents(thread_id, ordinal, record_id, turn_id, text, folded) VALUES(?,?,?,?,?,?)')
      .run(thread, ordinal, `${thread}-${ordinal}`, 'turn', text, folded);
    db.prepare('INSERT INTO messages_fts(rowid, folded) VALUES(?,?)').run(id, folded);
    db.prepare('INSERT INTO short_fts(rowid, tokens) VALUES(?,?)').run(id, shortTokens(folded));
  };
  const clear = thread => {
    for (const table of ['messages_fts', 'short_fts']) db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT id FROM documents WHERE thread_id=?)`).run(thread);
    db.prepare('DELETE FROM documents WHERE thread_id=?').run(thread);
  };
  for (let round = 0; round < 3; round++) {
    for (let t = 0; t < 6; t++) {
      clear(`t${t}`);
      for (let o = 1; o <= 20; o++) add(`t${t}`, o, `${words[(o + t + round) % words.length]} #${o} round ${round}`);
    }
  }
  for (let t = 0; t < 6; t++) db.prepare('INSERT INTO threads(thread_id, inode, file_path, source_size, source_updated, last_ordinal, last_record_id, preview, created_at, updated_at, source_generation) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(`t${t}`, t, `/t${t}`, 100, 5, 20, `t${t}-20`, 'preview', 1, 2, t);
  return db;
}

test('rebuilds chat-search as contentless FTS with identical hits for short and trigram queries', async () => {
  const dir = temp();
  try {
    const sourceFile = path.join(dir, 'chat-search.sqlite'), targetFile = path.join(dir, 'out', 'chat-search.sqlite');
    const source = legacyChatSearch(sourceFile);
    const queries = ['猫', '鹅', '报错', '端口', 'go', '%', 'sqlite', '数据库', '内存泄漏', 'npm install', '"quoted"', 'console.log(', '100%', 'round 2', 'nothing here'];
    const report = rebuildChatSearch(sourceFile, targetFile, { log: quiet, batch: 7, queries });
    assert.equal(report.sourceLayout, 'legacy');
    assert.equal(report.queriesTotal, queries.length);
    assert.equal(report.queriesIdentical, queries.length);
    assert.ok(report.queries.find(q => q.query === '猫').hits > 0 && report.queries.find(q => q.query === 'sqlite').hits > 0);
    assert.equal(report.tables.documents.target, 120);
    assert.equal(report.quickCheck, 'ok');
    const target = new DatabaseSync(targetFile, { readOnly: true });
    try {
      same(target.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_content'").all(), []);
      same(target.prepare('SELECT id, thread_id, ordinal, record_id, text, folded FROM documents ORDER BY id').all(),
        source.prepare('SELECT id, thread_id, ordinal, record_id, text, folded FROM documents ORDER BY id').all());
      same(target.prepare('SELECT * FROM threads ORDER BY thread_id').all(), source.prepare('SELECT * FROM threads ORDER BY thread_id').all());
      same(target.prepare("SELECT k, v FROM messages_fts_config WHERE k IN ('automerge','crisismerge','hashsize') ORDER BY k").all(), [{ k: 'automerge', v: 4 }, { k: 'crisismerge', v: 16 }, { k: 'hashsize', v: 1048576 }]);
      same(target.prepare('PRAGMA freelist_count').get(), { freelist_count: 0 });
    } finally { target.close(); }
    // The backend opens the rebuilt file as the contentless layout and keeps indexing into it.
    const threadEvents = path.join(dir, 'thread-events.sqlite');
    const te = new DatabaseSync(threadEvents);
    te.exec(`CREATE TABLE thread_files(thread_id TEXT PRIMARY KEY,file_path TEXT,inode INTEGER,size INTEGER,indexed_offset INTEGER,updated_at INTEGER,mtime_ms REAL,metadata_line TEXT,index_generation INTEGER);
      CREATE TABLE thread_records(thread_id TEXT,ordinal INTEGER,record_id TEXT,turn_id TEXT,kind TEXT,search_text TEXT,PRIMARY KEY(thread_id,ordinal));`);
    for (let t = 0; t < 6; t++) {
      te.prepare('INSERT INTO thread_files VALUES(?,?,?,?,?,?,?,?,?)').run(`t${t}`, `/t${t}`, t, 100, 100, 5, 1000, '{}', t);
      for (let o = 1; o <= 20; o++) te.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run(`t${t}`, o, `t${t}-${o}`, 'turn', 'user', 'x');
    }
    te.prepare('INSERT INTO thread_records VALUES(?,?,?,?,?,?)').run('t0', 21, 't0-21', 'turn', 'agent', '新增的独特内容');
    te.exec("UPDATE thread_files SET indexed_offset=200, updated_at=6 WHERE thread_id='t0'");
    const store = new ChatSearchStore(threadEvents, targetFile);
    try {
      assert.equal(store.layout, 'contentless');
      await store.sync();
      const owners = Array.from({ length: 6 }, (_, t) => ({ threadId: `t${t}`, projectId: 'p', rootPath: '/', displayName: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' }));
      assert.equal(store.search(owners, '独特内容').total, 1);
      assert.ok(store.search(owners, '猫').total > 0);
      assert.equal(store.takeClearSummary(), null);
    } finally { store.close(); te.close(); }
    source.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
