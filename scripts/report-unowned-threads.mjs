#!/usr/bin/env node
// Read-only report: Codex conversations of the pool accounts that no web user owns
// (absent from thread_owners, side_chats and thread_owner_archive), with the owner that can
// be inferred and how strong that inference is. Opens every database read-only, prints counts
// (thread ids only with --details), never conversation content, and never writes anything.
//
// usage: node scripts/report-unowned-threads.mjs [--pool account-pool.json] [--db codex-web.sqlite]
//                                               [--since-days N] [--details]
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : fallback; };
const poolFile = option("--pool", process.env.CODEX_WEB_ACCOUNT_POOL_FILE);
const dbFile = option("--db", process.env.CODEX_WEB_DATA_DIR ? path.join(process.env.CODEX_WEB_DATA_DIR, "codex-web.sqlite") : undefined);
const sinceDays = Number(option("--since-days", "0"));
const details = args.includes("--details");
if (!poolFile || !dbFile) {
  console.error("usage: report-unowned-threads.mjs --pool <account-pool.json> --db <codex-web.sqlite> [--since-days N] [--details]");
  process.exit(2);
}

const open = file => new DatabaseSync(file, { readOnly: true });
const web = open(dbFile);
const tables = new Set(web.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
const columns = table => tables.has(table) ? new Set(web.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)) : new Set();
const ids = (sql) => new Set(web.prepare(sql).all().map(row => row.id));
const owned = ids("SELECT thread_id AS id FROM thread_owners");
const sideChats = tables.has("side_chats") ? ids("SELECT thread_id AS id FROM side_chats WHERE thread_id IS NOT NULL") : new Set();
const archived = tables.has("thread_owner_archive") ? ids("SELECT thread_id AS id FROM thread_owner_archive") : new Set();
const users = ids("SELECT id FROM users");
const userMap = (table) => tables.has(table) && columns(table).has("user_id")
  ? new Map(web.prepare(`SELECT thread_id, user_id FROM ${table}`).all().map(row => [row.thread_id, row.user_id])) : new Map();
// Rows only an authenticated web session writes for that exact conversation.
const executionUser = userMap("thread_execution_settings");
const recoveryUser = userMap("thread_recovery_state");
const projects = web.prepare("SELECT id, user_id, root_path FROM projects").all()
  .map(row => ({ ...row, root: row.root_path.replace(/\/+$/, "") || "/" }));

/** Users whose most specific project root contains cwd (a heuristic: roots are shared). */
function cwdOwners(cwd) {
  const matches = projects.filter(project => cwd === project.root || project.root === "/" || cwd.startsWith(`${project.root}/`));
  if (!matches.length) return { users: [], project: null };
  const depth = Math.max(...matches.map(project => project.root === "/" ? 0 : project.root.length));
  const best = matches.filter(project => (project.root === "/" ? 0 : project.root.length) === depth);
  return { users: [...new Set(best.map(project => project.user_id))], project: best.length === 1 ? best[0] : null };
}

function latestStateDatabase(home) {
  const names = fs.existsSync(home) ? fs.readdirSync(home).filter(name => /^state_\d+\.sqlite$/.test(name)) : [];
  names.sort((left, right) => Number(right.match(/\d+/)[0]) - Number(left.match(/\d+/)[0]));
  return names[0] ? path.join(home, names[0]) : null;
}

const pool = JSON.parse(fs.readFileSync(poolFile, "utf8"));
const since = sinceDays > 0 ? Date.now() / 1000 - sinceDays * 86_400 : 0;
const counts = new Map();
const bump = (key, by = 1) => counts.set(key, (counts.get(key) ?? 0) + by);
const rows = [];
let subagents = 0, scanned = 0;
for (const account of pool.accounts.filter(entry => entry.enabled !== false)) {
  const file = latestStateDatabase(account.codexHome);
  if (!file) continue;
  const state = open(file);
  const stateColumns = new Set(state.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
  const pick = name => stateColumns.has(name) ? name : `NULL AS ${name}`;
  const threads = state.prepare(`SELECT id, source, ${pick("originator")}, cwd, updated_at FROM threads WHERE updated_at >= ?`).all(since);
  for (const thread of threads) {
    scanned += 1;
    // Native sub-agents belong to their parent conversation, not to a web owner.
    if (String(thread.source).trim().startsWith("{")) { subagents += 1; continue; }
    if (owned.has(thread.id) || sideChats.has(thread.id) || archived.has(thread.id)) continue;
    const origin = thread.originator === "codex_web_console" || thread.source === "vscode" ? "web (app-server)" : `native ${thread.source} (CLI)`;
    const direct = executionUser.get(thread.id) ?? recoveryUser.get(thread.id) ?? null;
    const evidence = executionUser.has(thread.id) ? "thread_execution_settings" : recoveryUser.has(thread.id) ? "thread_recovery_state" : null;
    const byCwd = cwdOwners(String(thread.cwd ?? ""));
    let user = null, basis = "unknown";
    if (direct && users.has(direct)) { user = direct; basis = evidence; }
    else if (direct) { basis = "deleted_user"; }
    else if (byCwd.users.length === 1) { user = byCwd.users[0]; basis = "cwd_project_only"; }
    else if (byCwd.users.length > 1) basis = "cwd_ambiguous";
    // A backfill into thread_owners needs a current project of that user containing cwd.
    const project = user ? projects.filter(entry => entry.user_id === user && (thread.cwd === entry.root || entry.root === "/" || String(thread.cwd).startsWith(`${entry.root}/`)))
      .sort((left, right) => right.root.length - left.root.length)[0] ?? null : null;
    const safe = basis === "thread_execution_settings" || basis === "thread_recovery_state";
    const target = !user ? "none" : project ? "thread_owners (project exists)" : "thread_owner_archive only (project removed)";
    rows.push({ id: thread.id, account: account.id, origin, user, basis, safe, target, updated: new Date(thread.updated_at * 1000).toISOString().slice(0, 10) });
    bump(`total`); bump(`account ${account.id}`); bump(`origin ${origin}`); bump(`basis ${basis}`);
    if (user) bump(`user ${user} (${basis})`);
    bump(`backfill ${safe ? "safe" : user ? "heuristic only" : "not inferable"} -> ${target}`);
  }
}

const section = (title, prefix) => {
  const entries = [...counts].filter(([key]) => key.startsWith(prefix)).sort((left, right) => right[1] - left[1]);
  if (!entries.length) return;
  console.log(`\n${title}`);
  for (const [key, value] of entries) console.log(`  ${String(value).padStart(5)}  ${key.slice(prefix.length).trim()}`);
};
console.log(`Scanned ${scanned} native threads${sinceDays > 0 ? ` updated in the last ${sinceDays} days` : ""}; ${subagents} are sub-agents (attributed via their parent).`);
console.log(`Unowned conversations (no thread_owners / side_chats / thread_owner_archive row): ${counts.get("total") ?? 0}`);
section("By account:", "account ");
section("By origin:", "origin ");
section("By evidence of the owner:", "basis ");
section("Inferred owner:", "user ");
section("Backfill assessment:", "backfill ");
console.log(`
Notes:
  thread_execution_settings / thread_recovery_state rows are written only by that user's authenticated
  web session for exactly this conversation, so they identify the owner ("safe"). cwd matches against
  project roots are heuristics (roots such as / or /home/example-user are shared) and should not be backfilled
  automatically. When the user's project no longer exists, thread_owners cannot be restored (its
  project_id must reference a live project); thread_owner_archive keeps usage attribution instead.
  This script changed nothing.`);
if (details) {
  console.log("\nthread_id\taccount\torigin\tinferred_user\tevidence\tbackfill_target\tupdated");
  for (const row of rows) console.log([row.id, row.account, row.origin, row.user ?? "-", row.basis, row.safe ? row.target : `${row.target} (manual review)`, row.updated].join("\t"));
}
