import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn, setTimeout as pause } from 'node:timers/promises';

// After each batch the indexer rests as long as the batch took (within these bounds). A huge first-time index then
// uses about half of the disk instead of all of it, so interactive reads sharing the disk are not starved.
const MIN_PAUSE_MS = 5, MAX_PAUSE_MS = 150;

// Hex tokens keep punctuation, Chinese and surrogate pairs literal. A small
// unigram/bigram index handles short substrings; every candidate is verified
// against the original (lowercased) message, so tokenization cannot add hits.
export function shortTokens(text) {
  const tokens = new Set();
  let previous;
  for (const character of text.toLowerCase()) {
    const first = character.codePointAt(0).toString(16);
    tokens.add(`u${first}`);
    if (previous !== undefined) tokens.add(`b${previous}x${first}`);
    previous = first;
  }
  return [...tokens].join(' ');
}

/** The FTS query for a search: 1-2 characters probe one short_fts token (no phrase, no positions), longer
 *  queries a trigram phrase in messages_fts. Hits are always re-checked with instr() on documents.folded. */
export function matchExpression(rawQuery) {
  const query = String(rawQuery).trim().toLowerCase();
  if (!query) return null;
  const chars = Array.from(query);
  const short = chars.length < 3;
  const expression = short ? (chars.length === 1
    ? `u${chars[0].codePointAt(0).toString(16)}`
    : `b${chars[0].codePointAt(0).toString(16)}x${chars[1].codePointAt(0).toString(16)}`)
    : `"${query.replaceAll('"', '""')}"`;
  return { query, table: short ? 'short_fts' : 'messages_fts', expression };
}

// Both FTS tables only map tokens to documents.id: search reads text, snippets and the instr() check from
// documents and never reads an FTS column (no snippet/highlight/bm25). So they are contentless and store no copy
// of the messages. contentless_delete=1 makes DELETE a real delete that merges discard; the original tables kept
// every deleted row's tokens as delete markers (25 M deletions grew them to ~19 GB). messages_fts keeps positions
// (detail=full) for multi-trigram phrases; short_fts only answers single-token queries, so detail=none.
// Rows are written with an explicit rowid (= documents.id) and deleted by rowid, which works for both layouts:
// a database built before this change (layout 'legacy') is still read and written in place. It is replaced
// offline by scripts/rebuild-chat-search.mjs, never migrated at startup.
const CONTENTLESS_FTS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(folded, tokenize='trigram', content='', contentless_delete=1);
  CREATE VIRTUAL TABLE IF NOT EXISTS short_fts USING fts5(tokens, tokenize='unicode61', content='', contentless_delete=1, detail=none);
`;

/** Creates missing tables (contentless FTS for a new database) and adds columns of later versions. */
export function createChatSearchSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      record_id TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL, folded TEXT NOT NULL,
      UNIQUE(thread_id, ordinal)
    );
    ${CONTENTLESS_FTS}
    CREATE TABLE IF NOT EXISTS threads (
      thread_id TEXT PRIMARY KEY, inode INTEGER, file_path TEXT, source_size INTEGER,
      source_updated INTEGER, last_ordinal INTEGER, last_record_id TEXT,
      preview TEXT NOT NULL DEFAULT '', created_at REAL, updated_at REAL
    );
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'source_generation')) {
      db.exec('ALTER TABLE threads ADD COLUMN source_generation INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** 'contentless' (current) or 'legacy' (FTS tables that keep a content copy). */
export function ftsLayout(db) {
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('messages_fts','short_fts')").all();
  const contentless = tables.length === 2 && tables.every(table => /content\s*=\s*(''|""|,|\))/i.test(table.sql) && /contentless_delete\s*=\s*1/i.test(table.sql));
  return contentless ? 'contentless' : 'legacy';
}

export class ChatSearchStore {
  constructor(sourcePath, searchPath) {
    this.source = new DatabaseSync(sourcePath, { readOnly: true });
    this.source.exec('PRAGMA busy_timeout=1000; PRAGMA cache_size=-8192');
    this.db = new DatabaseSync(searchPath);
    // auto_vacuum applies only to a new, empty file and must precede WAL; existing files keep their mode.
    this.db.exec(`
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=NORMAL;
      PRAGMA journal_size_limit=268435456;
      PRAGMA cache_size=-8192;
    `);
    createChatSearchSchema(this.db);
    this.layout = ftsLayout(this.db);
    this.clearStats = new Map();
    this.syncing = false;
    this.ready = false;
    this.error = null;
    this.generation = 0;
  }

  /** Upserts the thread row. A finished thread records the version it was indexed at; an unfinished one records
   *  source_updated=-1, which never equals a real version, so the next pass resumes from last_ordinal rather than
   *  skipping the thread as up to date (or starting over after a restart). */
  writeThreadRow(file, metadata, ordinal, lastId, preview, sourceSize, sourceUpdated) {
    this.db.prepare(`INSERT INTO threads(thread_id,inode,file_path,source_size,source_updated,last_ordinal,last_record_id,preview,created_at,updated_at,source_generation)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
      inode=excluded.inode,file_path=excluded.file_path,source_size=excluded.source_size,source_updated=excluded.source_updated,
      last_ordinal=excluded.last_ordinal,last_record_id=excluded.last_record_id,preview=excluded.preview,
      created_at=excluded.created_at,updated_at=excluded.updated_at,source_generation=excluded.source_generation`).run(
      file.thread_id, file.inode, file.file_path, sourceSize, sourceUpdated, ordinal, lastId, preview,
      Date.parse(metadata.timestamp ?? '') / 1000 || file.mtime_ms / 1000, file.mtime_ms / 1000, file.index_generation ?? 0
    );
  }

  /** Drops a thread from the index (atomically: FTS rows, documents and its progress row) and counts why. */
  clearThread(threadId, reason = 'unspecified') {
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN');
    try {
      for (const table of ['messages_fts', 'short_fts']) {
        this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT id FROM documents WHERE thread_id=?)`).run(threadId);
      }
      const removed = Number(this.db.prepare('DELETE FROM documents WHERE thread_id=?').run(threadId).changes);
      this.db.prepare('DELETE FROM threads WHERE thread_id=?').run(threadId);
      if (own) this.db.exec('COMMIT');
      const stats = this.clearStats.get(reason) ?? { threads: 0, documents: 0 };
      stats.threads += 1;
      stats.documents += removed;
      this.clearStats.set(reason, stats);
    } catch (error) {
      if (own && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** One line for the periodic log: threads (and their documents) dropped since the last call, by reason. */
  takeClearSummary() {
    if (!this.clearStats.size) return null;
    const parts = [...this.clearStats].map(([reason, { threads, documents }]) => `${reason}=${threads} threads/${documents} documents`);
    this.clearStats.clear();
    return `threads cleared for re-import: ${parts.join(', ')}`;
  }

  /** Why an already indexed thread must be re-imported from scratch, or null to continue from last_ordinal.
   *  thread-events bumps index_generation whenever it rebuilds or rolls back a thread (including a replaced
   *  file, a changed path and an in-place rewrite), so with that column the generation is authoritative: the
   *  file's inode, path and updated_at may change without the indexed records changing (a compressed rollout's
   *  cache copy, an index pass that found no new line), and treating those as rewrites re-imported unchanged
   *  threads. Databases without the column fall back to the original heuristics. */
  staleReason(previous, file, tail, hasGeneration) {
    if (previous.source_generation !== (file.index_generation ?? 0)) return 'generation';
    if (!hasGeneration) {
      if (previous.inode !== file.inode || previous.file_path !== file.file_path) return 'file-replaced';
      if (file.indexed_offset === previous.source_size && file.updated_at !== previous.source_updated) return 'rewritten';
    }
    if (file.indexed_offset < previous.source_size) return 'truncated';
    if (previous.last_ordinal && tail?.record_id !== previous.last_record_id) return 'tail-changed';
    return null;
  }

  async sync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      // Do not keep a source iterator open across await yieldTurn(): that pins
      // the WAL read snapshot for the entire potentially long search sync and
      // prevents the history writer from checkpointing. Snapshot only IDs, and
      // fetch each file's current metadata with a completed short read.
      // Version columns only: thread_files rows also carry a ~19 KB metadata_line, and
      // materialising it for every thread on every pass (thousands of threads, every
      // couple of seconds) cost tens of MB of short-lived strings per sync. A thread whose
      // version matches what is already indexed is skipped from this light snapshot; only
      // changed threads take the full read below, which re-checks everything as before.
      // Older source databases predate index_generation; the full read below already treats it as 0.
      const hasGeneration = this.source.prepare('PRAGMA table_info(thread_files)').all().some(column => column.name === 'index_generation');
      const versions = this.source.prepare(`SELECT thread_id, updated_at, indexed_offset${hasGeneration ? ', index_generation' : ''} FROM thread_files ORDER BY updated_at DESC`).all();
      const ids = versions.map(row => row.thread_id);
      const present = new Set(ids);
      const indexed = new Map();
      for (const row of this.db.prepare('SELECT thread_id, source_updated, source_size, source_generation FROM threads').all()) {
        indexed.set(row.thread_id, row);
        if (!present.has(row.thread_id)) this.clearThread(row.thread_id, 'removed');
      }
      let readFile = null; // prepared on first use: an all-unchanged pass never needs it
      for (const version of versions) {
        const known = indexed.get(version.thread_id);
        if (known && known.source_updated === version.updated_at && known.source_size === version.indexed_offset
          && known.source_generation === (version.index_generation ?? 0)) continue;
        const id = version.thread_id;
        readFile ??= this.source.prepare('SELECT * FROM thread_files WHERE thread_id=?');
        const file = readFile.get(id);
        if (!file) continue;
        let previous = this.db.prepare('SELECT * FROM threads WHERE thread_id=?').get(file.thread_id);
        if (previous?.source_updated === file.updated_at && previous.source_size === file.indexed_offset
          && previous.source_generation === (file.index_generation ?? 0)) continue;
        const tail = previous?.last_ordinal ? this.source.prepare(
          'SELECT record_id FROM thread_records WHERE thread_id=? AND ordinal=?'
        ).get(file.thread_id, previous.last_ordinal) : null;
        const stale = previous ? this.staleReason(previous, file, tail, hasGeneration) : null;
        if (stale) {
          this.clearThread(file.thread_id, stale);
          previous = null;
        }
        let ordinal = previous?.last_ordinal ?? 0;
        let lastId = previous?.last_record_id ?? '';
        let preview = previous?.preview ?? '';
        let metadata = {};
        try { metadata = JSON.parse(file.metadata_line ?? '{}').payload ?? {}; } catch { /* legacy metadata */ }
        for (;;) {
          const rows = this.source.prepare(`SELECT ordinal, record_id, turn_id, kind, search_text FROM thread_records
            WHERE thread_id=? AND ordinal>? AND kind IN ('user','agent') ORDER BY ordinal LIMIT 64`).iterate(file.thread_id, ordinal);
          let rowCount = 0;
          const batchStarted = performance.now();
          this.db.exec('BEGIN');
          try {
            for (const row of rows) {
              rowCount++;
              if (!preview && row.kind === 'user') preview = row.search_text.slice(0, 512);
              const folded = row.search_text.toLowerCase();
              const inserted = this.db.prepare(`INSERT OR IGNORE INTO documents(thread_id, ordinal, record_id, turn_id, text, folded)
                VALUES(?,?,?,?,?,?)`).run(file.thread_id, row.ordinal, row.record_id, row.turn_id, row.search_text, folded);
              if (inserted.changes) {
                this.db.prepare('INSERT INTO messages_fts(rowid,folded) VALUES(?,?)').run(inserted.lastInsertRowid, folded);
                this.db.prepare('INSERT INTO short_fts(rowid,tokens) VALUES(?,?)').run(inserted.lastInsertRowid, shortTokens(folded));
              }
              ordinal = row.ordinal;
              lastId = row.record_id;
            }
            // Save progress with the batch it covers, atomically, so an interruption loses at most one batch.
            if (rowCount) this.writeThreadRow(file, metadata, ordinal, lastId, preview, 0, -1);
            this.db.exec('COMMIT');
          } catch (error) { this.db.exec('ROLLBACK'); throw error; }
          if (!rowCount) break;
          await pause(Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, performance.now() - batchStarted)));
        }
        this.writeThreadRow(file, metadata, ordinal, lastId, preview, file.indexed_offset, file.updated_at);
        this.generation++;
        await yieldTurn();
      }
      this.ready = true;
      this.error = null;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally { this.syncing = false; }
  }

  search(owners, rawQuery, { offset = 0, limit = 30 } = {}) {
    const query = String(rawQuery).trim().toLowerCase();
    if (!query || !owners.length) return { data: [], total: 0, nextOffset: null, pendingThreads: 0,
      indexing: !this.ready, generation: this.generation, indexError: this.error };
    const ids = JSON.stringify(owners.map(owner => owner.threadId));
    const { table, expression } = matchExpression(query);
    const rows = this.db.prepare(`WITH hits AS (
      SELECT d.id, ROW_NUMBER() OVER(PARTITION BY d.thread_id ORDER BY d.ordinal DESC) AS rank,
        COUNT(*) OVER(PARTITION BY d.thread_id) AS hit_count
      FROM ${table} f JOIN documents d ON d.id=f.rowid
      WHERE ${table} MATCH ? AND d.thread_id IN (SELECT value FROM json_each(?)) AND instr(d.folded,?)>0
    ) SELECT d.thread_id, d.turn_id, d.record_id, d.ordinal,
      substr(d.text,max(1,instr(d.folded,?)-50),length(?)+160) AS snippet,h.hit_count
      FROM hits h JOIN documents d ON d.id=h.id WHERE h.rank<=3`).all(expression, ids, query, query, query);
    const byThread = new Map();
    for (const row of rows) {
      if (!byThread.has(row.thread_id)) byThread.set(row.thread_id, []);
      byThread.get(row.thread_id).push(row);
    }
    const summaries = new Map(this.db.prepare('SELECT * FROM threads WHERE thread_id IN (SELECT value FROM json_each(?))').all(ids).map(row => [row.thread_id, row]));
    const results = [];
    for (const owner of owners) {
      const summary = summaries.get(owner.threadId);
      const name = owner.displayName || summary?.preview?.split('\n')[0]?.slice(0, 100) || null;
      const preview = summary?.preview ?? '';
      const titleMatch = `${name ?? ''}\n${preview}`.toLowerCase().includes(query);
      const hits = byThread.get(owner.threadId) ?? [];
      if (!titleMatch && !hits.length) continue;
      const matches = hits.map(row => {
        return { threadId: owner.threadId, turnId: row.turn_id, itemId: row.record_id, ordinal: row.ordinal,
          query, snippet: row.snippet.replace(/\s+/g, ' '),
          cursor: Buffer.from(JSON.stringify({ v: 1, t: owner.threadId, o: row.ordinal + 1 })).toString('base64url') };
      });
      results.push({ id: owner.threadId, sessionId: owner.threadId, projectId: owner.projectId, name, preview,
        cwd: owner.rootPath, createdAt: summary?.created_at ?? Date.parse(owner.createdAt) / 1000,
        updatedAt: Math.max(summary?.updated_at ?? 0, Date.parse(owner.updatedAt) / 1000 || 0),
        turns: [], status: { type: 'idle' }, searchMatch: matches[0], searchMatches: matches,
        searchHitCount: hits[0]?.hit_count ?? 0, titleMatch });
    }
    results.sort((a,b) => Number(b.titleMatch)-Number(a.titleMatch) || b.updatedAt-a.updatedAt || a.id.localeCompare(b.id));
    return { data: results.slice(offset, offset + limit), total: results.length,
      nextOffset: offset + limit < results.length ? offset + limit : null,
      indexing: !this.ready, pendingThreads: owners.filter(owner => !summaries.has(owner.threadId)).length,
      generation: this.generation, indexError: this.error };
  }

  searchThreadHits(threadId, rawQuery, limit = 1000) {
    const query = String(rawQuery).trim().toLowerCase();
    if (!query) return { data: [], total: 0, indexing: !this.ready };
    const { table, expression } = matchExpression(query);
    const rows = this.db.prepare(`SELECT d.record_id, d.turn_id, d.ordinal,
      substr(d.text,max(1,instr(d.folded,?)-50),length(?)+160) AS snippet,
      COUNT(*) OVER() AS hit_count FROM ${table} f JOIN documents d ON d.id=f.rowid
      WHERE ${table} MATCH ? AND d.thread_id=? AND instr(d.folded,?)>0
      ORDER BY d.ordinal ASC LIMIT ?`).all(query, query, expression, threadId, query, Math.min(2000, Math.max(1, limit)));
    return { data: rows.map(row => {
      return { threadId, turnId: row.turn_id, itemId: row.record_id, ordinal: row.ordinal,
        query, snippet: row.snippet.replace(/\s+/g, ' '),
        cursor: Buffer.from(JSON.stringify({ v: 1, t: threadId, o: row.ordinal + 1 })).toString('base64url') };
    }), total: rows[0]?.hit_count ?? 0, indexing: !this.ready };
  }

  /** Hits in a migrated thread's frozen display history (reclaude transfers/<id>/display.sqlite). The native rollout
   *  keeps a model-input copy of that transcript under other record and turn IDs which the page never renders, so
   *  native hits there cannot be located; search what is displayed instead. Message items only, like the native
   *  index (user/agent). turnId mirrors projection() in migrationDisplay.ts for claude-code sources; the cursor
   *  ({v,t,ds}) is resolved by readMigrationDisplay. */
  searchDisplayHits(file, threadId, transferId, rawQuery, limit = 1000) {
    const query = String(rawQuery).trim().toLowerCase();
    if (!query) return { data: [], total: 0 };
    const display = new DatabaseSync(file, { readOnly: true });
    try {
      display.exec('PRAGMA busy_timeout=1000');
      const mapping = display.prepare('SELECT last_user FROM mappings WHERE seq=?');
      const rows = display.prepare(`SELECT seq, turn_id, item_id, json_extract(header,'$.portableSeq') AS portable,
        json_extract(body,'$.text') AS text FROM items
        WHERE json_extract(body,'$.type') IN ('agentMessage','userMessage') AND instr(lower(json_extract(body,'$.text')),?)>0
        ORDER BY seq ASC LIMIT ?`).all(query, Math.min(2000, Math.max(1, limit)));
      return { data: rows.map(row => {
        const last = Number.isSafeInteger(row.portable) ? mapping.get(row.portable) : undefined;
        const turnId = last && Number(last.last_user) >= 0
          ? `migration-${transferId}-${last.last_user}` : `migration-history:${transferId}:${row.turn_id}`;
        const text = String(row.text ?? '');
        const at = Math.max(0, text.toLowerCase().indexOf(query));
        return { threadId, turnId, itemId: row.item_id, query,
          snippet: text.slice(Math.max(0, at - 50), at + query.length + 160).replace(/\s+/g, ' '),
          cursor: Buffer.from(JSON.stringify({ v: 1, t: threadId, ds: row.seq })).toString('base64url') };
      }), total: rows.length };
    } finally { display.close(); }
  }

  close() { this.db.close(); this.source.close(); }
}
