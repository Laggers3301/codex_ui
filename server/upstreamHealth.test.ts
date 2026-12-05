import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyLogRow, readPoolAccounts, RETRY_TARGET, TURN_TARGET, UpstreamHealthScanner, type PoolAccount } from "./upstreamHealth.js";

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const SPAN = 'session_loop{thread_id=01a24646-1fd9-7ec2-b9ad-5750de293c1b}:turn{otel.name="session_task.turn"}: ';
const CAPACITY = SPAN + "stream disconnected - retrying sampling request (1/5 in 308.99s)... turn_id=01a24646-2020-7102-9e9a-68b7001a3374 retries=1 max_retries=5 sampling_error=Selected model is at capacity. Please try a different model.";
const DROP = SPAN + "stream disconnected - retrying sampling request (1/5 in 0.2s)... turn_id=01a24646-2020-7102-9e9a-68b7001a3374 retries=1 max_retries=5 sampling_error=stream closed before response.completed";
const SUCCESS = SPAN + "post sampling token usage turn_id=01a24646-2020-7102-9e9a-68b7001a3374 total_usage_tokens=92826";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-health-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function createLogDb(home: string): DatabaseSync {
  fs.mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(path.join(home, "logs_2.sqlite"));
  db.exec(`CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ts_nanos INTEGER NOT NULL, level TEXT NOT NULL,
    target TEXT NOT NULL, feedback_log_body TEXT, module_path TEXT, file TEXT, line INTEGER, thread_id TEXT, process_uuid TEXT, estimated_bytes INTEGER NOT NULL DEFAULT 0)`);
  return db;
}
function insert(db: DatabaseSync, ts: number, level: string, target: string, body: string): void {
  db.prepare("INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body) VALUES (?, 0, ?, ?, ?)").run(ts, level, target, body);
}
function noise(db: DatabaseSync, ts: number, count: number): void {
  for (let index = 0; index < count; index += 1) insert(db, ts, "TRACE", "codex_app_server::message_processor", `noise ${index} at capacity`);
}

describe("upstream health scanner", () => {
  it("classifies retry and success rows", () => {
    expect(classifyLogRow(RETRY_TARGET, CAPACITY)).toBe("capacity");
    expect(classifyLogRow(RETRY_TARGET, DROP)).toBe("otherRetry");
    expect(classifyLogRow(TURN_TARGET, SUCCESS)).toBe("success");
    expect(classifyLogRow("codex_core::client", CAPACITY)).toBeNull();
  });

  it("counts capacity failures and successful samples per window, in small yielding chunks", async () => {
    const home = path.join(root, "a");
    const db = createLogDb(home);
    insert(db, NOW_S - 2 * 86_400, "WARN", RETRY_TARGET, CAPACITY); // older than 24 h
    noise(db, NOW_S - 2 * 86_400, 20);
    insert(db, NOW_S - 3 * 3_600, "WARN", RETRY_TARGET, CAPACITY); // 24 h only
    noise(db, NOW_S - 3 * 3_600, 20);
    insert(db, NOW_S - 5 * 60, "WARN", RETRY_TARGET, CAPACITY);
    insert(db, NOW_S - 5 * 60, "INFO", RETRY_TARGET, CAPACITY); // wrong level: ignored
    for (let index = 0; index < 3; index += 1) insert(db, NOW_S - 120, "TRACE", TURN_TARGET, SUCCESS);
    insert(db, NOW_S - 120, "TRACE", TURN_TARGET, SPAN + "turn sampling started"); // no success mark
    insert(db, NOW_S - 60, "WARN", RETRY_TARGET, DROP);
    noise(db, NOW_S - 30, 20);
    db.close();

    let yields = 0;
    const accounts: PoolAccount[] = [{ id: "a", label: "Account A", codexHome: home }];
    const scanner = new UpstreamHealthScanner({ accounts: () => accounts, now: () => NOW, chunkRows: 4, minChunkRows: 2, maxChunkRows: 4, sliceBudgetMs: 0, yieldFn: async () => { yields += 1; } });
    await scanner.refresh();
    const [account] = scanner.snapshot().accounts;
    expect(account).toMatchObject({ accountId: "a", label: "Account A", available: true, complete: true, error: null });
    expect(account.last15m).toEqual({ capacity: 1, otherRetry: 1, success: 3 });
    expect(account.last1h).toEqual({ capacity: 1, otherRetry: 1, success: 3 });
    expect(account.last24h).toEqual({ capacity: 2, otherRetry: 1, success: 3 });
    expect(account.lastCapacityAt).toBe((NOW_S - 5 * 60) * 1000);
    expect(account.lastSuccessAt).toBe((NOW_S - 120) * 1000);
    expect(account.coverageFrom).toBe(NOW - 86_400_000);
    expect(yields).toBeGreaterThan(5);
  });

  it("scans incrementally, throttles refreshes and resets when the log database is recreated", async () => {
    const home = path.join(root, "b");
    let db = createLogDb(home);
    insert(db, NOW_S - 60, "WARN", RETRY_TARGET, CAPACITY);
    insert(db, NOW_S - 60, "TRACE", TURN_TARGET, SUCCESS);
    let now = NOW;
    const scanner = new UpstreamHealthScanner({ accounts: () => [{ id: "b", codexHome: home }], now: () => now, minRefreshMs: 30_000 });
    await scanner.refresh();
    expect(scanner.snapshot().accounts[0].last15m).toEqual({ capacity: 1, otherRetry: 0, success: 1 });

    insert(db, NOW_S - 10, "TRACE", TURN_TARGET, SUCCESS);
    await scanner.refresh(); // throttled: nothing new is read
    expect(scanner.snapshot().accounts[0].last15m.success).toBe(1);
    now += 31_000;
    await scanner.refresh();
    expect(scanner.snapshot().accounts[0].last15m).toEqual({ capacity: 1, otherRetry: 0, success: 2 }); // no double counting

    db.close();
    fs.rmSync(path.join(home, "logs_2.sqlite"));
    db = createLogDb(home);
    insert(db, NOW_S, "TRACE", TURN_TARGET, SUCCESS);
    db.close();
    await scanner.refresh(true);
    expect(scanner.snapshot().accounts[0].last15m).toEqual({ capacity: 0, otherRetry: 0, success: 1 });
    expect(scanner.snapshot().accounts[0].coverageFrom).toBe(NOW); // the new database only reaches back to its first row
  });

  it("reports unreadable accounts without failing the others", async () => {
    const home = path.join(root, "ok");
    const db = createLogDb(home);
    insert(db, NOW_S - 1, "WARN", RETRY_TARGET, CAPACITY);
    db.close();
    const pool = path.join(root, "pool.json");
    fs.writeFileSync(pool, JSON.stringify({ accounts: [
      { id: "missing", codexHome: path.join(root, "missing"), kind: "api-provider", enabled: false },
      { id: "ok", codexHome: home },
      { id: "", codexHome: home }
    ] }));
    expect(readPoolAccounts(pool).map(account => account.id)).toEqual(["missing", "ok"]);
    const scanner = new UpstreamHealthScanner({ poolFile: pool, now: () => NOW });
    await scanner.refresh();
    const [missing, ok] = scanner.snapshot().accounts;
    expect(missing).toMatchObject({ accountId: "missing", available: false, enabled: false, kind: "api-provider" });
    expect(missing.error).toBeTruthy();
    expect(ok).toMatchObject({ available: true, last15m: { capacity: 1, otherRetry: 0, success: 0 } });
  });

  it("joins concurrent refreshes into one pass and stops after close", async () => {
    const home = path.join(root, "c");
    const db = createLogDb(home);
    for (let index = 0; index < 30; index += 1) insert(db, NOW_S - 30, "WARN", RETRY_TARGET, CAPACITY);
    db.close();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let passes = 0;
    const scanner = new UpstreamHealthScanner({
      accounts: () => { passes += 1; return [{ id: "c", codexHome: home }]; },
      now: () => NOW, chunkRows: 5, minChunkRows: 5, maxChunkRows: 5, sliceBudgetMs: 0, yieldFn: () => gate
    });
    const first = scanner.refresh(), second = scanner.refresh(true);
    expect(scanner.scanning).toBe(true);
    expect(scanner.snapshot().scanning).toBe(true);
    release();
    await Promise.all([first, second]);
    expect(passes).toBe(1);
    expect(scanner.scanning).toBe(false);
    expect(scanner.snapshot().accounts[0].last15m.capacity).toBe(30);
    scanner.close();
    await scanner.refresh(true);
    expect(passes).toBe(1);
  });

  it("keeps each chunk query short on a large log", async () => {
    const home = path.join(root, "big");
    const db = createLogDb(home);
    db.exec("BEGIN");
    const body = "x".repeat(600);
    for (let index = 0; index < 40_000; index += 1) {
      insert(db, NOW_S - 3_600 + Math.floor(index / 20), index % 500 === 0 ? "WARN" : "TRACE", index % 500 === 0 ? RETRY_TARGET : "codex_core::client", index % 500 === 0 ? CAPACITY : body);
    }
    db.exec("COMMIT");
    db.close();
    const scanner = new UpstreamHealthScanner({ accounts: () => [{ id: "big", codexHome: home }], now: () => NOW });
    await scanner.refresh();
    expect(scanner.snapshot().accounts[0].last24h.capacity).toBe(80);
    // Adaptive chunks target ~8 ms; allow generous headroom for slow CI machines.
    expect(scanner.maxChunkMs).toBeLessThan(150);
  });
});
