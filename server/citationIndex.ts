import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { serverConfig } from "./config.js";
import { readableRolloutPath } from "./rolloutStorage.js";

/**
 * Web citations in Codex answers are private-use tokens such as
 * U+E200 "cite" U+E202 "turn23search6" U+E201. The ref ids name results of the
 * hosted web tool, whose rollout records carry the URL and title:
 *   - web_search_end events list structured results ({ref_id, url, title, domain});
 *   - tool outputs print "Title (url)" followed by the result's cite token.
 * This module indexes those pairs per rollout file (append-only, scanned
 * incrementally) so the transcript can show real source links.
 */

export interface CitationSource { url: string; title: string; domain: string }
export type CitationMap = Record<string, CitationSource>;

const refPattern = /^[a-z]+\d+[a-z_]+\d+$/i;
export function isCitationRef(value: string): boolean {
  return value.length > 0 && value.length <= 64 && refPattern.test(value);
}

// The search index sometimes returns GitHub pages under a mangled Fastly host
// ("ithub.global.ssl.fastly.net"), which does not serve them.
const githubMirrorHost = /^g?ithub\.global\.ssl\.fastly\.net$/i;

function safeUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (githubMirrorHost.test(url.hostname)) { url.protocol = "https:"; url.hostname = "github.com"; }
    return url.toString();
  } catch {
    return null;
  }
}

function domainOf(url: string, given: unknown): string {
  if (typeof given === "string" && given.trim() && !githubMirrorHost.test(given.trim())) return given.trim().replace(/^www\./i, "").slice(0, 120);
  try { return new URL(url).hostname.replace(/^www\./i, ""); } catch { return ""; }
}

function cleanTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 300) : "";
}

const textCitation = /(?:^|\n)([^\n]*?) ?\((https?:\/\/\S+)\)[ \t]*\r?\ncite([^\n]+)/g;

/** Every (ref, source) pair a single rollout record line provides. */
export function extractCitationSources(line: string): Array<[string, CitationSource]> {
  let record: unknown;
  try { record = JSON.parse(line); } catch { return []; }
  const found = new Map<string, CitationSource>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 10 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return; }
    const entry = value as Record<string, unknown>;
    const ref = typeof entry.ref_id === "string" ? entry.ref_id.trim() : "";
    const url = safeUrl(entry.url);
    if (ref && url && isCitationRef(ref)) {
      found.set(ref, { url, title: cleanTitle(entry.title) || domainOf(url, entry.domain), domain: domainOf(url, entry.domain) });
    }
    for (const child of Object.values(entry)) {
      if (typeof child === "string") {
        // Tool outputs are often a JSON-encoded content array inside a string.
        if (depth < 6 && /^\s*[[{]/.test(child) && (child.includes("cite") || child.includes("\\ue200cite") || child.includes("ref_id"))) {
          try { visit(JSON.parse(child), depth + 1); continue; } catch { /* plain text that merely starts with a bracket */ }
        }
        if (child.includes("cite")) {
          for (const match of child.matchAll(textCitation)) {
            const textUrl = safeUrl(match[2]);
            const textRef = match[3].trim();
            if (!textUrl || !isCitationRef(textRef) || found.has(textRef)) continue;
            found.set(textRef, { url: textUrl, title: cleanTitle(match[1]) || domainOf(textUrl, null), domain: domainOf(textUrl, null) });
          }
        }
      } else if (child && typeof child === "object") {
        visit(child, depth + 1);
      }
    }
  };
  visit(record, 0);
  return [...found];
}

let database: DatabaseSync | null = null;
let databasePath: string | null = null;

/** Tests point the index at a temporary file. */
export function setCitationIndexPathForTests(file: string | null): void {
  database?.close();
  database = null;
  databasePath = file;
}

function db(): DatabaseSync {
  if (database) return database;
  const file = databasePath ?? path.join(serverConfig.dataDir, "citation-index.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  database = new DatabaseSync(file);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS citation_scans (file TEXT PRIMARY KEY, identity TEXT NOT NULL, offset INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS citation_sources (
      file TEXT NOT NULL, ref TEXT NOT NULL, offset INTEGER NOT NULL,
      url TEXT NOT NULL, title TEXT NOT NULL, domain TEXT NOT NULL,
      PRIMARY KEY (file, ref, offset)
    );
  `);
  return database;
}

// A line can only carry a citation source if it mentions one of these.
const lineMarkers = [Buffer.from('"web_search_end"'), Buffer.from("cite"), Buffer.from("\\ue200cite\\ue202"), Buffer.from('"ref_id"')];
const maxLineBytes = 64 * 1024 * 1024;
const scans = new Map<string, Promise<void>>();
let scanQueue: Promise<unknown> = Promise.resolve();

async function scan(file: string): Promise<void> {
  const readable = await readableRolloutPath(file);
  const stat = await fsp.stat(readable);
  // inode numbers are reused after a delete; the head (session metadata with its
  // unique id) tells a replaced file apart from one that only grew.
  const head = Buffer.alloc(Math.min(4096, stat.size));
  if (head.length) { const handle = await fsp.open(readable, "r"); try { await handle.read(head, 0, head.length, 0); } finally { await handle.close(); } }
  const identity = `${stat.dev}:${stat.ino}:${createHash("sha256").update(head.subarray(0, Math.min(head.length, 1024))).digest("hex").slice(0, 32)}`;
  const store = db();
  const row = store.prepare("SELECT identity, offset FROM citation_scans WHERE file = ?").get(file) as { identity?: string; offset?: number } | undefined;
  let offset = Number(row?.offset ?? 0);
  if (!row || row.identity !== identity || offset > stat.size) {
    // Replaced or truncated: the old offsets no longer describe this file.
    store.prepare("DELETE FROM citation_sources WHERE file = ?").run(file);
    offset = 0;
  }
  if (offset >= stat.size) {
    if (!row || row.identity !== identity) store.prepare("INSERT OR REPLACE INTO citation_scans(file, identity, offset) VALUES (?, ?, ?)").run(file, identity, offset);
    return;
  }
  const insert = store.prepare("INSERT OR REPLACE INTO citation_sources(file, ref, offset, url, title, domain) VALUES (?, ?, ?, ?, ?, ?)");
  const stream = fs.createReadStream(readable, { start: offset, end: stat.size - 1, highWaterMark: 1 << 20 });
  let carry: Buffer = Buffer.alloc(0);
  let base = offset;
  let skipping = false;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let start = 0;
    store.exec("BEGIN");
    try {
      for (let newline = buffer.indexOf(10, start); newline >= 0; newline = buffer.indexOf(10, start)) {
        if (!skipping) {
          const line = buffer.subarray(start, newline);
          if (lineMarkers.some((marker) => line.indexOf(marker) >= 0)) {
            for (const [ref, source] of extractCitationSources(line.toString("utf8"))) {
              insert.run(file, ref, base + start, source.url, source.title, source.domain);
            }
          }
        }
        skipping = false;
        start = newline + 1;
      }
      store.exec("COMMIT");
    } catch (error) {
      store.exec("ROLLBACK");
      throw error;
    }
    base += start;
    carry = Buffer.from(buffer.subarray(start));
    if (carry.length > maxLineBytes) { base += carry.length; carry = Buffer.alloc(0); skipping = true; }
  }
  // An unterminated last line is still being written; read it next time.
  store.prepare("INSERT OR REPLACE INTO citation_scans(file, identity, offset) VALUES (?, ?, ?)").run(file, identity, base);
}

function scanOnce(file: string): Promise<void> {
  const running = scans.get(file);
  if (running) return running;
  // One file at a time: a first scan of a large rollout is pure sequential I/O.
  const job = scanQueue.then(() => scan(file)).finally(() => scans.delete(file));
  scanQueue = job.catch(() => undefined);
  scans.set(file, job);
  return job;
}

/** Resolve refs to the latest source at or before `maxOffset` (a ref id can
 * repeat after compaction restarts the turn numbering). */
export async function resolveCitationRefs(file: string, refs: string[], maxOffset?: number): Promise<CitationMap> {
  const wanted = [...new Set(refs.filter(isCitationRef))];
  if (!wanted.length) return {};
  await scanOnce(file);
  const query = db().prepare("SELECT url, title, domain FROM citation_sources WHERE file = ? AND ref = ? AND offset <= ? ORDER BY offset DESC LIMIT 1");
  const limit = typeof maxOffset === "number" && Number.isFinite(maxOffset) ? maxOffset : Number.MAX_SAFE_INTEGER;
  const result: CitationMap = {};
  for (const ref of wanted) {
    const row = query.get(file, ref, limit) as { url?: string; title?: string; domain?: string } | undefined;
    // Rows indexed before a normalisation rule existed are corrected on the way out.
    const url = row?.url ? safeUrl(row.url) : null;
    if (url) result[ref] = { url, title: row!.title ?? "", domain: domainOf(url, row!.domain) };
  }
  return result;
}
