#!/usr/bin/env node
// Offline rebuild of the chat search index (data/backend/chat-search.sqlite) into the contentless layout.
//
//   node scripts/rebuild-chat-search.mjs <source chat-search.sqlite> <target.sqlite> [--batch N] [--queries file] [--force]
//
// documents and threads are copied unchanged (same ids, same progress rows) inside ONE read transaction of the
// read-only source, and both FTS tables are rebuilt from documents.folded with rowid = documents.id: exactly what
// the worker indexes, without the content copies and the delete markers of 25 M past deletions. The schema comes
// from backend/server/chatSearchStore.mjs (createChatSearchSchema), so the result is what a new install creates.
// Built as <target>.building; verified (row counts, quick_check, and the hits of real-style queries compared
// with the source in the same snapshot) and only then renamed to <target>. Re-running needs --force to replace.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createChatSearchSchema, ftsLayout, matchExpression, shortTokens } from '../server/chatSearchStore.mjs';

// Constructed for this check (not taken from any conversation): Chinese and English, 1-2 characters (short_fts)
// and longer (trigram phrases), punctuation, quotes, paths and mixed case.
export const DEFAULT_QUERIES = [
  '猫', '鹅', '锁', '慢', '😀', '%', '报错', '内存', '端口', '索引', '超时', '部署', 'ok', 'js', 'vm', 'Go',
  'sqlite', 'vitest', 'docker compose', 'npm install', 'git rebase', 'node_modules', 'localhost:4576', 'segmentation fault',
  'out of memory', 'TypeError', 'select * from', 'console.log(', '"quoted"', '100%', 'readme.md', 'https://',
  'websocket', 'tailscale', 'zstd', '数据库', '内存泄漏', '为什么会', '怎么解决', '缓存命中率', '性能优化', '账号池',
  '测试用例', '前端页面', '接口返回', '时间线', 'Error: ENOENT', '中文 mixed'
];

function parseArgs(argv) {
  const options = { batch: 50000, force: false, queries: null, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') options.force = true;
    else if (arg === '--batch') options.batch = Number(argv[++i]);
    else if (arg === '--queries') options.queries = fs.readFileSync(argv[++i], 'utf8').split('\n').map(line => line.trim()).filter(Boolean);
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else options.positional.push(arg);
  }
  if (options.positional.length !== 2) throw new Error('usage: rebuild-chat-search.mjs <source.sqlite> <target.sqlite> [--batch N] [--queries file] [--force]');
  return options;
}

const fileSize = file => fs.statSync(file, { throwIfNoEntry: false })?.size ?? null;
const rssMiB = () => Math.round(process.memoryUsage().rss / 1048576);
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
const quote = name => `"${name.replaceAll('"', '""')}"`;
const pragma = (db, name) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get())[0]);

function removeDatabase(file) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
}

/** Ids the search would consider for a query: FTS candidates, and those that pass the instr() check. */
function queryHits(db, rawQuery) {
  const match = matchExpression(rawQuery);
  if (!match) return null;
  const { table, expression, query } = match;
  const candidates = db.prepare(`SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ? ORDER BY rowid`).all(expression).map(row => row.id);
  const hits = db.prepare(`SELECT d.id FROM ${table} f JOIN documents d ON d.id=f.rowid WHERE ${table} MATCH ? AND instr(d.folded, ?)>0 ORDER BY d.id`)
    .all(expression, query).map(row => row.id);
  return { table, candidates, hits };
}

const sameIds = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);

export function rebuildChatSearch(sourcePath, targetPath, { batch = 50000, force = false, queries = DEFAULT_QUERIES, log = console.log } = {}) {
  const started = performance.now();
  const source = path.resolve(sourcePath), target = path.resolve(targetPath);
  if (source === target) throw new Error('target must differ from source');
  if (fs.existsSync(target) && !force) throw new Error(`${target} exists (use --force to replace it)`);
  const building = `${target}.building`;
  removeDatabase(building);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const report = { source, target, sourceBytes: fileSize(source), sourceWalBytesAtStart: fileSize(`${source}-wal`), tables: {} };

  const src = new DatabaseSync(source, { readOnly: true });
  src.exec('PRAGMA busy_timeout=10000; PRAGMA cache_size=-65536');
  // defensive:false: node:sqlite enables SQLITE_DBCONFIG_DEFENSIVE by default, which silently keeps
  // journal_mode=OFF from taking effect. Only this scratch file is opened that way.
  const dst = new DatabaseSync(building, { defensive: false });
  dst.exec(`PRAGMA page_size=4096; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=OFF;
    PRAGMA synchronous=OFF; PRAGMA cache_size=-131072; PRAGMA temp_store=FILE;`);
  report.buildJournalMode = dst.prepare('PRAGMA journal_mode').get().journal_mode;
  try {
    createChatSearchSchema(dst);
    if (ftsLayout(dst) !== 'contentless') throw new Error('target did not get the contentless FTS layout');
    // Bulk-load settings: big in-memory term buffers and no incremental merging (with automerge=4 the trigram
    // index was rewritten level after level, ~400 documents/s after the first 400k); the segments are merged
    // once by 'optimize' below. FTS5 defaults are written back before the file is handed over.
    for (const [option, value] of [['hashsize', 128 * 1024 * 1024], ['automerge', 0], ['crisismerge', 64]]) {
      for (const table of ['messages_fts', 'short_fts']) dst.exec(`INSERT INTO ${table}(${table}, rank) VALUES('${option}', ${value})`);
    }

    src.exec('BEGIN');
    src.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    report.sourceLayout = ftsLayout(src);
    for (const table of ['documents', 'threads']) {
      const columns = columnsOf(src, table);
      if (JSON.stringify(columns) !== JSON.stringify(columnsOf(dst, table))) throw new Error(`column mismatch in ${table}: ${columns.join(',')}`);
    }

    // threads: progress rows, unchanged.
    {
      const columns = columnsOf(src, 'threads');
      const insert = dst.prepare(`INSERT INTO threads(${columns.map(quote).join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
      let rows = 0;
      dst.exec('BEGIN');
      for (const row of src.prepare(`SELECT ${columns.map(quote).join(',')} FROM threads ORDER BY thread_id`).iterate()) {
        insert.run(...columns.map(column => row[column])); rows++;
      }
      dst.exec('COMMIT');
      report.tables.threads = { copied: rows };
    }

    // documents in id order, each indexed in both FTS tables under its own id.
    {
      const tableStarted = performance.now();
      const columns = columnsOf(src, 'documents');
      const insert = dst.prepare(`INSERT INTO documents(${columns.map(quote).join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
      const trigram = dst.prepare('INSERT INTO messages_fts(rowid, folded) VALUES(?, ?)');
      const short = dst.prepare('INSERT INTO short_fts(rowid, tokens) VALUES(?, ?)');
      let rows = 0, foldedBytes = 0;
      dst.exec('BEGIN');
      for (const row of src.prepare(`SELECT ${columns.map(quote).join(',')} FROM documents ORDER BY id`).iterate()) {
        insert.run(...columns.map(column => row[column]));
        trigram.run(row.id, row.folded);
        short.run(row.id, shortTokens(row.folded));
        foldedBytes += Buffer.byteLength(row.folded);
        if (++rows % batch === 0) {
          dst.exec('COMMIT'); dst.exec('BEGIN');
          if (rows % (batch * 5) === 0) log(`documents: ${rows} rows, ${((performance.now() - tableStarted) / 1000).toFixed(0)} s, rss ${rssMiB()} MiB`);
        }
      }
      dst.exec('COMMIT');
      report.tables.documents = { copied: rows, foldedBytes, seconds: +((performance.now() - tableStarted) / 1000).toFixed(1) };
      log(`documents: copied and indexed ${rows} rows in ${report.tables.documents.seconds} s`);
    }

    for (const table of ['documents', 'threads']) {
      report.tables[table].source = Number(src.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      report.tables[table].target = Number(dst.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      if (report.tables[table].source !== report.tables[table].copied || report.tables[table].target !== report.tables[table].copied) {
        throw new Error(`row count mismatch in ${table}: ${JSON.stringify(report.tables[table])}`);
      }
    }
    for (const table of ['messages_fts', 'short_fts']) {
      const rows = Number(dst.prepare(`SELECT COUNT(*) AS n FROM ${table}_docsize`).get().n);
      if (rows !== report.tables.documents.copied) throw new Error(`${table} holds ${rows} rows for ${report.tables.documents.copied} documents`);
      report.tables[table] = { rows };
    }

    const optimizeStarted = performance.now();
    for (const table of ['messages_fts', 'short_fts']) {
      dst.exec(`INSERT INTO ${table}(${table}) VALUES('optimize')`);
      for (const [option, value] of [['hashsize', 1048576], ['automerge', 4], ['crisismerge', 16]]) dst.exec(`INSERT INTO ${table}(${table}, rank) VALUES('${option}', ${value})`);
    }
    report.optimizeSeconds = +((performance.now() - optimizeStarted) / 1000).toFixed(1);
    report.freePagesAfterOptimize = pragma(dst, 'freelist_count');
    dst.exec('PRAGMA incremental_vacuum');
    log(`optimized in ${report.optimizeSeconds} s; returned ${report.freePagesAfterOptimize} free pages`);

    // The same queries against the source snapshot and the new file must consider the same documents.
    const comparisons = [];
    const queryStarted = performance.now();
    for (const query of queries) {
      const before = queryHits(src, query), after = queryHits(dst, query);
      if (!before) continue;
      comparisons.push({
        query, table: before.table, candidates: before.candidates.length, hits: before.hits.length,
        sameCandidates: sameIds(before.candidates, after.candidates), sameHits: sameIds(before.hits, after.hits),
        ...(sameIds(before.hits, after.hits) ? {} : { newHits: after.hits.length, newCandidates: after.candidates.length })
      });
    }
    report.querySeconds = +((performance.now() - queryStarted) / 1000).toFixed(1);
    report.queries = comparisons;
    report.queriesIdentical = comparisons.filter(entry => entry.sameHits && entry.sameCandidates).length;
    report.queriesTotal = comparisons.length;
    log(`queries: ${report.queriesIdentical}/${report.queriesTotal} identical (short_fts ${comparisons.filter(c => c.table === 'short_fts').length}, trigram ${comparisons.filter(c => c.table === 'messages_fts').length})`);
    src.exec('COMMIT');
    report.sourceWalBytesAtEnd = fileSize(`${source}-wal`);
    report.readTransactionSeconds = +((performance.now() - started) / 1000).toFixed(1);
    src.close();
    if (report.queriesIdentical !== report.queriesTotal) throw new Error(`query results differ: ${JSON.stringify(comparisons.filter(entry => !entry.sameHits || !entry.sameCandidates))}`);

    const check = dst.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]);
    if (check.length !== 1 || check[0] !== 'ok') throw new Error(`quick_check: ${check.slice(0, 5).join('; ')}`);
    for (const table of ['messages_fts', 'short_fts']) dst.exec(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`);
    report.quickCheck = 'ok';
    report.ftsIntegrity = 'ok';
    report.pragmas = Object.fromEntries(['page_size', 'auto_vacuum', 'freelist_count', 'page_count'].map(name => [name, pragma(dst, name)]));
    dst.exec('PRAGMA journal_mode=WAL');
    dst.close();
  } catch (error) {
    try { if (src.isOpen) { if (src.isTransaction) src.exec('ROLLBACK'); src.close(); } } catch { /* already closed */ }
    try { if (dst.isOpen) dst.close(); } catch { /* already closed */ }
    removeDatabase(building);
    throw error;
  }
  removeDatabase(target);
  fs.renameSync(building, target);
  report.targetBytes = fileSize(target);
  report.seconds = +((performance.now() - started) / 1000).toFixed(1);
  report.maxRssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = rebuildChatSearch(options.positional[0], options.positional[1], { ...options, queries: options.queries ?? DEFAULT_QUERIES });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(`rebuild-chat-search: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
