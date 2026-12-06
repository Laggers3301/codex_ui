#!/usr/bin/env node
// Online backup of the account pool's databases and member/pool configuration.
//
//   node scripts/backup-pool-db.mjs [--dry-run] [--target DIR] [--pool DIR]
//        [--keep-daily 7] [--keep-weekly 4] [--keep-reclaude N] [--skip-reclaude]
//
// Each run writes <target>/<YYYYMMDD-HHMMSS>/ (mode 700, files 600):
//   codex-web.sqlite.zst          VACUUM INTO snapshot of data/backend/codex-web.sqlite
//   reclaude-sessions.sqlite.zst  VACUUM INTO snapshot of data/reclaude/sessions.sqlite
//   pool-files.tar.zst            member store, account-pool.json, account-pool-state.json
//   manifest.json                 sizes, sha256, PRAGMA quick_check results, timings
// Snapshots come from a read-only connection (a consistent WAL read snapshot that
// never blocks the live writers); every snapshot must pass PRAGMA quick_check
// before it is compressed with zstd -T2 -10. Retention keeps the newest
// --keep-daily snapshots plus the newest snapshot of each of the --keep-weekly
// most recent older ISO weeks; --keep-reclaude limits how many snapshots keep
// the (large) reclaude database. --dry-run changes nothing and prints the
// sources and the snapshots/files that would be kept or deleted.
// Run it with low priority: ionice -c3 nice -n19 node scripts/backup-pool-db.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SNAPSHOT_NAME = /^\d{8}-\d{6}$/;

export function parseArgs(argv) {
  const options = {
    dryRun: false,
    target: path.join(os.homedir(), "pool-backups"),
    pool: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    keepDaily: 7,
    keepWeekly: 4,
    keepReclaude: Infinity,
    skipReclaude: false
  };
  const number = (name, value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} needs a non-negative integer`);
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => { if (index + 1 >= argv.length) throw new Error(`${arg} needs a value`); return argv[++index]; };
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--target") options.target = path.resolve(next());
    else if (arg === "--pool") options.pool = path.resolve(next());
    else if (arg === "--keep-daily") options.keepDaily = number(arg, next());
    else if (arg === "--keep-weekly") options.keepWeekly = number(arg, next());
    else if (arg === "--keep-reclaude") options.keepReclaude = number(arg, next());
    else if (arg === "--skip-reclaude") options.skipReclaude = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

export function sources(pool, { skipReclaude = false } = {}) {
  return {
    databases: [
      { name: "codex-web.sqlite", path: path.join(pool, "data", "backend", "codex-web.sqlite") },
      ...(skipReclaude ? [] : [{ name: "reclaude-sessions.sqlite", path: path.join(pool, "data", "reclaude", "sessions.sqlite") }])
    ],
    // Copied byte for byte (never parsed). Stored under these names in pool-files.tar.zst.
    files: [
      { name: "data/auth/member-passwords.json", path: path.join(pool, "data", "auth", "member-passwords.json") },
      { name: "account-pool.json", path: path.join(pool, "account-pool.json") },
      { name: "data/account-pool-state.json", path: path.join(pool, "data", "account-pool-state.json") }
    ]
  };
}

export function snapshotStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function stampDate(stamp) {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
}

/** ISO 8601 week ("2026-W49") of a local date. */
export function isoWeek(date) {
  const day = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((day - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Which snapshots stay. Daily: the newest keepDaily. Weekly: among the older
 * ones, the newest of each ISO week, for the keepWeekly most recent weeks.
 * Reclaude: only the newest keepReclaude kept snapshots retain that database.
 */
export function retentionPlan(stamps, { keepDaily = 7, keepWeekly = 4, keepReclaude = Infinity } = {}) {
  const ordered = [...new Set(stamps)].filter((stamp) => SNAPSHOT_NAME.test(stamp)).sort().reverse();
  const daily = ordered.slice(0, keepDaily);
  const weekly = [];
  const seenWeeks = new Set();
  for (const stamp of ordered.slice(keepDaily)) {
    const week = isoWeek(stampDate(stamp));
    if (seenWeeks.has(week)) continue;
    seenWeeks.add(week);
    if (weekly.length < keepWeekly) weekly.push(stamp);
  }
  const keep = ordered.filter((stamp) => daily.includes(stamp) || weekly.includes(stamp));
  return {
    keep,
    daily,
    weekly,
    remove: ordered.filter((stamp) => !keep.includes(stamp)),
    reclaudeKeep: keep.slice(0, keepReclaude),
    reclaudeRemove: keep.slice(keepReclaude)
  };
}

const log = (event, details = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));

function run(command, args) {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`);
}

function sha256(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function sizeOf(file) { try { return fs.statSync(file).size; } catch { return null; } }

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(child);
    else if (entry.isFile()) total += fs.statSync(child).size;
  }
  return total;
}

const gib = (bytes) => bytes === null ? null : Math.round(bytes / 1024 ** 3 * 100) / 100;

function listSnapshots(target) {
  try {
    return fs.readdirSync(target, { withFileTypes: true }).filter((entry) => entry.isDirectory() && SNAPSHOT_NAME.test(entry.name)).map((entry) => entry.name);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Online, consistent copy through a read-only connection, then PRAGMA quick_check. */
async function snapshotDatabase(source, destination) {
  const { DatabaseSync } = await import("node:sqlite");
  const started = Date.now();
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 60000");
    db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
  } finally { db.close(); }
  fs.chmodSync(destination, 0o600);
  const snapshotMs = Date.now() - started;
  const checkStarted = Date.now();
  const check = new DatabaseSync(destination, { readOnly: true });
  let rows;
  try { rows = check.prepare("PRAGMA quick_check").all().map((row) => Object.values(row)[0]); } finally { check.close(); }
  return { snapshotMs, quickCheck: rows, quickCheckMs: Date.now() - checkStarted, ok: rows.length === 1 && rows[0] === "ok" };
}

function compress(file) {
  const started = Date.now();
  run("zstd", ["-q", "-T2", "-10", "--rm", file, "-o", `${file}.zst`]);
  fs.chmodSync(`${file}.zst`, 0o600);
  return Date.now() - started;
}

function acquireLock(target) {
  const lock = path.join(target, ".backup.lock");
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = Number(fs.readFileSync(lock, "utf8"));
    let alive = false;
    try { if (owner > 0) { process.kill(owner, 0); alive = true; } } catch { alive = false; }
    if (alive) throw new Error(`another backup (pid ${owner}) is running`);
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  }
  return () => fs.rmSync(lock, { force: true });
}

function applyRetention(target, plan) {
  for (const stamp of plan.remove) {
    fs.rmSync(path.join(target, stamp), { recursive: true, force: true });
    log("retention.removed", { snapshot: stamp });
  }
  for (const stamp of plan.reclaudeRemove) {
    const file = path.join(target, stamp, "reclaude-sessions.sqlite.zst");
    if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); log("retention.reclaude_removed", { snapshot: stamp }); }
  }
}

function describePlan(target, plan) {
  const files = (stamp) => {
    const dir = path.join(target, stamp);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => `${stamp}/${name}`) : [`${stamp}/ (new snapshot)`];
  };
  return {
    keep: plan.keep.map((stamp) => ({ snapshot: stamp, tier: plan.daily.includes(stamp) ? "daily" : "weekly", files: files(stamp).filter((file) => !(plan.reclaudeRemove.includes(stamp) && file.endsWith("reclaude-sessions.sqlite.zst"))) })),
    delete: [
      ...plan.remove.flatMap(files),
      ...plan.reclaudeRemove.map((stamp) => `${stamp}/reclaude-sessions.sqlite.zst`).filter((file) => fs.existsSync(path.join(target, file)))
    ]
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const { databases, files } = sources(options.pool, options);
  const stamp = snapshotStamp();
  const retention = { keepDaily: options.keepDaily, keepWeekly: options.keepWeekly, keepReclaude: options.keepReclaude };

  if (options.dryRun) {
    const plan = retentionPlan([...listSnapshots(options.target), stamp], retention);
    console.log(JSON.stringify({
      dryRun: true, target: options.target, newSnapshot: stamp,
      sources: [...databases, ...files].map((item) => ({ name: item.name, path: item.path, sizeGiB: gib(sizeOf(item.path)) })),
      ...describePlan(options.target, plan)
    }, null, 2));
    return 0;
  }

  process.umask(0o077);
  fs.mkdirSync(options.target, { recursive: true, mode: 0o700 });
  fs.chmodSync(options.target, 0o700);
  const release = acquireLock(options.target);
  const partial = path.join(options.target, `${stamp}.partial`);
  const started = Date.now();
  try {
    // Leftovers of interrupted runs (the lock guarantees none is in progress).
    for (const name of fs.readdirSync(options.target)) if (name.endsWith(".partial")) fs.rmSync(path.join(options.target, name), { recursive: true, force: true });
    const needed = databases.reduce((sum, db) => sum + (sizeOf(db.path) ?? 0), 0) * 1.2 + 1024 ** 3;
    const disk = fs.statfsSync(options.target);
    if (disk.bavail * disk.bsize < needed) throw new Error(`not enough free space in ${options.target}: need ${gib(needed)} GiB`);
    fs.mkdirSync(partial, { mode: 0o700 });
    // VACUUM INTO's sort temp files go next to the snapshot, not to /tmp or /var/tmp.
    process.env.SQLITE_TMPDIR = partial;
    const manifest = { stamp, host: os.hostname(), pool: options.pool, databases: [], files: [] };

    for (const database of databases) {
      if (!fs.existsSync(database.path)) throw new Error(`missing database ${database.path}`);
      const output = path.join(partial, database.name);
      log("snapshot.start", { database: database.name, sourceBytes: sizeOf(database.path) });
      const result = await snapshotDatabase(database.path, output);
      const snapshotBytes = sizeOf(output);
      if (!result.ok) throw new Error(`PRAGMA quick_check failed for ${database.name}: ${result.quickCheck.slice(0, 5).join("; ")}`);
      const compressMs = compress(output);
      const compressed = `${output}.zst`;
      const entry = { name: database.name, source: database.path, sourceBytes: sizeOf(database.path), snapshotBytes, compressedBytes: sizeOf(compressed), sha256: sha256(compressed), quickCheck: "ok", snapshotMs: result.snapshotMs, quickCheckMs: result.quickCheckMs, compressMs };
      manifest.databases.push(entry);
      log("snapshot.done", entry);
    }

    const staging = path.join(partial, "pool-files");
    for (const file of files) {
      if (!fs.existsSync(file.path)) { manifest.files.push({ name: file.name, missing: true }); log("file.missing", { name: file.name }); continue; }
      const destination = path.join(staging, file.name);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.copyFileSync(file.path, destination);
      fs.chmodSync(destination, 0o600);
      manifest.files.push({ name: file.name, bytes: sizeOf(destination) });
    }
    const tarball = path.join(partial, "pool-files.tar");
    run("tar", ["-cf", tarball, "-C", staging, "."]);
    fs.rmSync(staging, { recursive: true, force: true });
    compress(tarball);
    manifest.poolFiles = { compressedBytes: sizeOf(`${tarball}.zst`), sha256: sha256(`${tarball}.zst`) };
    manifest.totalMs = Date.now() - started;
    fs.writeFileSync(path.join(partial, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(partial, path.join(options.target, stamp));

    const plan = retentionPlan(listSnapshots(options.target), retention);
    applyRetention(options.target, plan);
    log("backup.done", { snapshot: stamp, totalMs: manifest.totalMs, snapshotGiB: gib(directorySize(path.join(options.target, stamp))), targetGiB: gib(directorySize(options.target)), kept: plan.keep });
    return 0;
  } catch (error) {
    fs.rmSync(partial, { recursive: true, force: true });
    log("backup.failed", { error: error instanceof Error ? error.message : String(error) });
    return 1;
  } finally {
    release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { log("backup.failed", { error: error?.message ?? String(error) }); process.exitCode = 1; });
}
