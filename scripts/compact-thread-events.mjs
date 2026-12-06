#!/usr/bin/env node
// Offline compaction of the thread history index (data/backend/thread-events.sqlite).
//
//   node scripts/compact-thread-events.mjs <source.sqlite> <target.sqlite> [--samples N] [--batch N] [--force]
//
// The source is opened read-only and copied inside ONE read transaction, so the copy is a consistent snapshot
// even while the backend keeps writing (thread_files.indexed_offset and the records it covers always match).
// The target gets the source's exact table and index definitions, is created as page_size 4096 and
// auto_vacuum=INCREMENTAL (the backend then returns freed pages itself), and applies the storage rules of
// backend/server/threadEventIndex.ts: search_text is kept only for user/agent records and session_meta lines
// lose base_instructions. thread_records are written in (thread_id, ordinal) order, so each thread's rows
// are contiguous; rowids are renumbered (nothing refers to them). Built as <target>.building, verified
// (row counts, quick_check, sampled threads compared row by row with the source snapshot) and only then
// renamed to <target>. Re-running replaces an earlier result only with --force.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const MESSAGE_KINDS = new Set(['user', 'agent']);
const TABLES = ['thread_files', 'thread_turns', 'thread_records'];

/** Same rule as compactSessionMetaLine in backend/server/threadEventIndex.ts. */
export function compactSessionMetaLine(line) {
  if (typeof line !== 'string' || !line.includes('"base_instructions"')) return line;
  try {
    const record = JSON.parse(line);
    const payload = record && typeof record.payload === 'object' && record.payload && !Array.isArray(record.payload) ? record.payload : null;
    if (!payload || !('base_instructions' in payload)) return line;
    const { base_instructions: _omitted, ...rest } = payload;
    return JSON.stringify({ ...record, payload: rest });
  } catch {
    return line;
  }
}

function parseArgs(argv) {
  const options = { samples: 16, batch: 20000, force: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') options.force = true;
    else if (arg === '--samples') options.samples = Number(argv[++i]);
    else if (arg === '--batch') options.batch = Number(argv[++i]);
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else options.positional.push(arg);
  }
  if (options.positional.length !== 2) throw new Error('usage: compact-thread-events.mjs <source.sqlite> <target.sqlite> [--samples N] [--batch N] [--force]');
  return options;
}

const fileSize = file => fs.statSync(file, { throwIfNoEntry: false })?.size ?? null;
const rssMiB = () => Math.round(process.memoryUsage().rss / 1048576);
const columnsOf = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
const quote = name => `"${name.replaceAll('"', '""')}"`;
const schemaKey = entry => `${entry.type}|${entry.name}`;
const bySchemaKey = (x, y) => (schemaKey(x) < schemaKey(y) ? -1 : schemaKey(x) > schemaKey(y) ? 1 : 0);

function removeDatabase(file) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
}

export function compactThreadEvents(sourcePath, targetPath, { samples = 16, batch = 20000, force = false, log = console.log } = {}) {
  const started = performance.now();
  const source = path.resolve(sourcePath), target = path.resolve(targetPath);
  if (source === target) throw new Error('target must differ from source');
  if (fs.existsSync(target) && !force) throw new Error(`${target} exists (use --force to replace it)`);
  const building = `${target}.building`;
  removeDatabase(building);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const report = { source, target, sourceBytes: fileSize(source), sourceWalBytesAtStart: fileSize(`${source}-wal`), tables: {}, kinds: {} };

  const src = new DatabaseSync(source, { readOnly: true });
  src.exec('PRAGMA busy_timeout=10000; PRAGMA cache_size=-65536');
  // defensive:false: node:sqlite enables SQLITE_DBCONFIG_DEFENSIVE by default, which silently keeps
  // journal_mode=OFF from taking effect. Only this scratch file is opened that way.
  const dst = new DatabaseSync(building, { defensive: false });
  // auto_vacuum and page_size must be set before the first table exists. No journal while building:
  // the file is discarded on any failure.
  dst.exec(`PRAGMA page_size=4096; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=OFF;
    PRAGMA synchronous=OFF; PRAGMA cache_size=-131072; PRAGMA temp_store=FILE;`);
  report.buildJournalMode = dst.prepare('PRAGMA journal_mode').get().journal_mode;
  try {
    // One read transaction: every later SELECT on src sees the same snapshot.
    src.exec('BEGIN');
    src.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    const schema = src.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all();
    const tables = schema.filter(entry => entry.type === 'table');
    for (const table of TABLES) if (!tables.some(entry => entry.name === table)) throw new Error(`source lacks table ${table}`);
    const skipped = tables.filter(entry => !TABLES.includes(entry.name) && !TABLES.some(name => entry.name.startsWith(`${name}_fts`)) && !entry.name.startsWith('sqlite_'));
    if (skipped.length) log(`note: not copied (unknown to the backend): ${skipped.map(entry => entry.name).join(', ')}`);
    const legacyFts = tables.filter(entry => entry.name.startsWith('thread_records_fts'));
    if (legacyFts.length) log(`note: legacy FTS not copied: ${legacyFts.map(entry => entry.name).join(', ')}`);
    for (const table of TABLES) dst.exec(schema.find(entry => entry.type === 'table' && entry.name === table).sql);
    const indexes = schema.filter(entry => entry.type === 'index' && TABLES.includes(entry.tbl_name));

    const copy = (table, select, transform) => {
      const columns = columnsOf(src, table);
      if (JSON.stringify(columns) !== JSON.stringify(columnsOf(dst, table))) throw new Error(`column mismatch in ${table}`);
      const insert = dst.prepare(`INSERT INTO ${table}(${columns.map(quote).join(',')}) VALUES(${columns.map(() => '?').join(',')})`);
      const tableStarted = performance.now();
      let rows = 0;
      dst.exec('BEGIN');
      for (const row of src.prepare(select(columns)).iterate()) {
        insert.run(...columns.map(column => transform ? transform(column, row) : row[column]));
        if (++rows % batch === 0) {
          dst.exec('COMMIT'); dst.exec('BEGIN');
          if (rows % (batch * 25) === 0) log(`${table}: ${rows} rows, ${((performance.now() - tableStarted) / 1000).toFixed(0)} s, rss ${rssMiB()} MiB`);
        }
      }
      dst.exec('COMMIT');
      report.tables[table] = { copied: rows, seconds: +((performance.now() - tableStarted) / 1000).toFixed(1) };
      log(`${table}: copied ${rows} rows in ${report.tables[table].seconds} s`);
    };

    let metaBefore = 0, metaAfter = 0;
    copy('thread_files', columns => `SELECT ${columns.map(quote).join(',')} FROM thread_files ORDER BY thread_id`, (column, row) => {
      if (column !== 'metadata_line') return row[column];
      const compacted = compactSessionMetaLine(row.metadata_line);
      metaBefore += Buffer.byteLength(row.metadata_line ?? ''); metaAfter += Buffer.byteLength(compacted ?? '');
      return compacted;
    });
    report.metadataLineBytes = { before: metaBefore, after: metaAfter };
    copy('thread_turns', columns => `SELECT ${columns.map(quote).join(',')} FROM thread_turns ORDER BY thread_id, turn_id`);
    // CASE keeps SQLite from even reading the overflow pages of text that is dropped.
    let keptText = 0;
    copy('thread_records', columns => `SELECT ${columns.map(column => column === 'search_text'
      ? `CASE WHEN kind IN ('user','agent') THEN search_text ELSE '' END AS search_text` : quote(column)).join(',')}
      FROM thread_records ORDER BY thread_id, ordinal`, (column, row) => {
      if (column === 'kind') report.kinds[row.kind] = (report.kinds[row.kind] ?? 0) + 1;
      if (column === 'search_text') keptText += Buffer.byteLength(row.search_text);
      return row[column];
    });
    report.keptSearchTextBytes = keptText;

    // Source row counts in the same snapshot.
    for (const table of TABLES) {
      report.tables[table].source = Number(src.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      report.tables[table].target = Number(dst.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      if (report.tables[table].source !== report.tables[table].copied || report.tables[table].target !== report.tables[table].copied) {
        throw new Error(`row count mismatch in ${table}: ${JSON.stringify(report.tables[table])}`);
      }
    }

    // Row-by-row comparison of sampled threads against the source snapshot: the largest, the most rebuilt
    // and a deterministic spread of the rest.
    const byCount = dst.prepare('SELECT thread_id, COUNT(*) AS n FROM thread_records GROUP BY thread_id ORDER BY n DESC').all();
    const generations = columnsOf(dst, 'thread_files').includes('index_generation')
      ? dst.prepare('SELECT thread_id FROM thread_files ORDER BY index_generation DESC, thread_id LIMIT 3').all().map(row => row.thread_id) : [];
    const sampleIds = new Set([...byCount.slice(0, 3).map(row => row.thread_id), ...generations]);
    for (let i = 0; sampleIds.size < Math.min(samples, byCount.length) && i < byCount.length; i++) {
      sampleIds.add(byCount[Math.floor((i * 7919) % byCount.length)].thread_id);
    }
    const recordColumns = columnsOf(dst, 'thread_records');
    const fileColumns = columnsOf(dst, 'thread_files');
    let sampledRows = 0;
    // Streamed side by side (a large thread's tool text alone can exceed the JS heap). The source side
    // selects the raw columns and applies the rule here, independently of the copy's CASE.
    const sourceRecords = src.prepare(`SELECT ${recordColumns.map(column => column === 'search_text'
      ? `CASE WHEN kind IN ('user','agent') THEN search_text END AS search_text` : quote(column)).join(',')}
      FROM thread_records WHERE thread_id=? ORDER BY ordinal`);
    const copiedRecords = dst.prepare(`SELECT ${recordColumns.map(quote).join(',')} FROM thread_records WHERE thread_id=? ORDER BY ordinal`);
    for (const threadId of sampleIds) {
      const a = sourceRecords.iterate(threadId), b = copiedRecords.iterate(threadId);
      for (;;) {
        const x = a.next(), y = b.next();
        if (x.done || y.done) {
          if (x.done !== y.done) throw new Error(`sample ${threadId}: row counts differ after ${sampledRows} rows`);
          break;
        }
        const expected = x.value, copied = y.value;
        for (const column of recordColumns) {
          const value = column === 'search_text' ? (MESSAGE_KINDS.has(expected.kind) ? expected.search_text : '') : expected[column];
          if (value !== copied[column]) throw new Error(`sample ${threadId} ordinal ${expected.ordinal}: ${column} differs`);
        }
        sampledRows += 1;
      }
      const turnsSql = 'SELECT turn_id, start_offset, end_offset FROM thread_turns WHERE thread_id=? ORDER BY turn_id';
      if (JSON.stringify(src.prepare(turnsSql).all(threadId)) !== JSON.stringify(dst.prepare(turnsSql).all(threadId))) throw new Error(`sample ${threadId}: thread_turns differ`);
      const fileSql = `SELECT ${fileColumns.map(quote).join(',')} FROM thread_files WHERE thread_id=?`;
      const fa = src.prepare(fileSql).get(threadId), fb = dst.prepare(fileSql).get(threadId);
      for (const column of fileColumns) {
        const expected = column === 'metadata_line' ? compactSessionMetaLine(fa?.[column]) : fa?.[column];
        if (expected !== fb?.[column]) throw new Error(`sample ${threadId}: thread_files.${column} differs`);
      }
    }
    report.samples = { threads: sampleIds.size, rows: sampledRows };
    log(`verified ${sampleIds.size} sampled threads (${sampledRows} records) against the source snapshot`);
    src.exec('COMMIT');
    report.sourceWalBytesAtEnd = fileSize(`${source}-wal`);
    report.readTransactionSeconds = +((performance.now() - started) / 1000).toFixed(1);
    src.close();

    const indexStarted = performance.now();
    for (const index of indexes) if (index.sql) dst.exec(index.sql);
    report.indexSeconds = +((performance.now() - indexStarted) / 1000).toFixed(1);
    log(`created ${indexes.length} indexes in ${report.indexSeconds} s`);
    const check = dst.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]);
    if (check.length !== 1 || check[0] !== 'ok') throw new Error(`quick_check: ${check.slice(0, 5).join('; ')}`);
    report.quickCheck = 'ok';
    const targetSchema = dst.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL").all().sort(bySchemaKey);
    const sourceSchema = schema.filter(entry => TABLES.includes(entry.tbl_name)).sort(bySchemaKey);
    if (JSON.stringify(targetSchema) !== JSON.stringify(sourceSchema.map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql })))) throw new Error('schema differs from source');
    report.pragmas = Object.fromEntries(['page_size', 'auto_vacuum', 'freelist_count', 'page_count'].map(name => [name, Number(Object.values(dst.prepare(`PRAGMA ${name}`).get())[0])]));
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
    const report = compactThreadEvents(options.positional[0], options.positional[1], options);
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(`compact-thread-events: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
