// node --test scripts/backup-pool-db.test.mjs   (needs zstd and tar; writes only below os.tmpdir())
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { isoWeek, main, parseArgs, retentionPlan, snapshotStamp } from "./backup-pool-db.mjs";

const stampOf = (y, m, d) => snapshotStamp(new Date(y, m - 1, d, 4, 40, 0));

test("keeps 7 daily and the newest snapshot of the 4 most recent older weeks", () => {
  // One snapshot per day for 60 days, 2026-10-08 .. 2026-12-06.
  const stamps = Array.from({ length: 60 }, (_, index) => snapshotStamp(new Date(2026, 9, 8 + index, 4, 40, 0)));
  const plan = retentionPlan(stamps, { keepDaily: 7, keepWeekly: 4 });
  assert.deepEqual(plan.daily, ["20261206-044000", "20261205-044000", "20261204-044000", "20261203-044000", "20261202-044000", "20261201-044000", "20261130-044000"]);
  // 2026-11-30 is a Monday: the rest of week 49 is daily; older weeks end on Sundays.
  assert.deepEqual(plan.weekly, ["20261129-044000", "20261122-044000", "20261115-044000", "20261108-044000"]);
  assert.equal(plan.keep.length, 11);
  assert.equal(plan.remove.length, 49);
  assert.ok(plan.remove.every((stamp) => !plan.keep.includes(stamp)));
  assert.equal(isoWeek(new Date(2026, 10, 30)), "2026-W49");
  assert.equal(isoWeek(new Date(2027, 0, 1)), "2026-W53");
});

test("limits the reclaude database to the newest N kept snapshots", () => {
  const stamps = [stampOf(2026, 12, 1), stampOf(2026, 12, 2), stampOf(2026, 12, 3), stampOf(2026, 12, 4), stampOf(2026, 12, 5)];
  const plan = retentionPlan(stamps, { keepDaily: 7, keepWeekly: 4, keepReclaude: 3 });
  assert.deepEqual(plan.reclaudeKeep, [stampOf(2026, 12, 5), stampOf(2026, 12, 4), stampOf(2026, 12, 3)]);
  assert.deepEqual(plan.reclaudeRemove, [stampOf(2026, 12, 2), stampOf(2026, 12, 1)]);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(retentionPlan(["notes", "20261201-044000.partial", stampOf(2026, 12, 1)]).keep, [stampOf(2026, 12, 1)]);
});

test("parses options and rejects unknown ones", () => {
  const options = parseArgs(["--dry-run", "--target", "/x/backups", "--keep-reclaude", "3"]);
  assert.equal(options.dryRun, true);
  assert.equal(options.target, "/x/backups");
  assert.equal(options.keepReclaude, 3);
  assert.equal(options.keepDaily, 7);
  assert.throws(() => parseArgs(["--keep-daily", "-1"]));
  assert.throws(() => parseArgs(["--delete-everything"]));
});

function fixturePool(root) {
  const pool = path.join(root, "pool");
  for (const dir of ["data/backend", "data/reclaude", "data/auth"]) fs.mkdirSync(path.join(pool, dir), { recursive: true });
  for (const [file, rows] of [["data/backend/codex-web.sqlite", 500], ["data/reclaude/sessions.sqlite", 200]]) {
    const db = new DatabaseSync(path.join(pool, file));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
    const insert = db.prepare("INSERT INTO t (body) VALUES (?)");
    for (let index = 0; index < rows; index += 1) insert.run(`row ${index} ${"x".repeat(200)}`);
    db.close();
  }
  fs.writeFileSync(path.join(pool, "data/auth/member-passwords.json"), "{\"users\":{}}\n");
  fs.writeFileSync(path.join(pool, "account-pool.json"), "{\"accounts\":[]}\n");
  fs.writeFileSync(path.join(pool, "data/account-pool-state.json"), "{}\n");
  return pool;
}

test("writes a verified, compressed, private snapshot and applies retention", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pool-backup-"));
  const log = console.log;
  try {
    const pool = fixturePool(root);
    const target = path.join(root, "backups");
    // Ten old snapshots, one a day; plus a live writer holding the WAL open.
    fs.mkdirSync(target, { mode: 0o700 });
    for (let day = 1; day <= 10; day += 1) {
      const dir = path.join(target, stampOf(2026, 11, day));
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "reclaude-sessions.sqlite.zst"), "old");
      fs.writeFileSync(path.join(dir, "codex-web.sqlite.zst"), "old");
    }
    fs.mkdirSync(path.join(target, "20261101-000000.partial"));
    const writer = new DatabaseSync(path.join(pool, "data/backend/codex-web.sqlite"));
    writer.exec("INSERT INTO t (body) VALUES ('uncheckpointed')");

    const printed = [];
    console.log = (line) => printed.push(String(line));
    assert.equal(await main(["--dry-run", "--pool", pool, "--target", target, "--keep-reclaude", "3"]), 0);
    const dry = JSON.parse(printed.join("\n"));
    // Planned: new + Nov 10..5 daily; Nov 4 (week 45) and Nov 1 (week 44) weekly.
    assert.deepEqual(dry.keep.map((item) => item.tier), ["daily", "daily", "daily", "daily", "daily", "daily", "daily", "weekly", "weekly"]);
    assert.deepEqual(dry.keep.slice(-2).map((item) => item.snapshot), [stampOf(2026, 11, 4), stampOf(2026, 11, 1)]);
    assert.equal(dry.delete.filter((file) => file.startsWith(stampOf(2026, 11, 3)) || file.startsWith(stampOf(2026, 11, 2))).length, 4);
    assert.equal(dry.delete.filter((file) => file.endsWith("reclaude-sessions.sqlite.zst")).length, 8);
    assert.equal(fs.readdirSync(target).length, 11, "dry run changes nothing");

    printed.length = 0;
    assert.equal(await main(["--pool", pool, "--target", target, "--keep-reclaude", "3", "--keep-daily", "7", "--keep-weekly", "4"]), 0);
    console.log = log;
    writer.close();
    const snapshots = fs.readdirSync(target).sort();
    assert.ok(!snapshots.some((name) => name.endsWith(".partial")));
    const newest = snapshots.at(-1);
    const dir = path.join(target, newest);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["codex-web.sqlite.zst", "manifest.json", "pool-files.tar.zst", "reclaude-sessions.sqlite.zst"]);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.databases.map((db) => db.quickCheck), ["ok", "ok"]);

    // The snapshot restores and contains the row still sitting in the WAL.
    const restored = path.join(root, "restored.sqlite");
    assert.equal(spawnSync("zstd", ["-q", "-d", path.join(dir, "codex-web.sqlite.zst"), "-o", restored]).status, 0);
    const check = new DatabaseSync(restored, { readOnly: true });
    assert.equal(check.prepare("SELECT count(*) AS n FROM t").get().n, 501);
    check.close();
    const listing = spawnSync("tar", ["--zstd", "-tf", path.join(dir, "pool-files.tar.zst")], { encoding: "utf8" }).stdout;
    assert.match(listing, /data\/auth\/member-passwords\.json/);
    assert.match(listing, /account-pool\.json/);

    // 7 daily + 2 weekly (the fixture spans two older weeks); reclaude only in the newest 3.
    assert.equal(snapshots.length, 9);
    assert.ok(!snapshots.includes(stampOf(2026, 11, 3)) && !snapshots.includes(stampOf(2026, 11, 2)));
    const withReclaude = snapshots.filter((name) => fs.existsSync(path.join(target, name, "reclaude-sessions.sqlite.zst")));
    assert.deepEqual(withReclaude, snapshots.slice(-3));
  } finally {
    console.log = log;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
