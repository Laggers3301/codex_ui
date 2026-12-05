import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { installSqlDiagnostics } from "./dbDiagnostics";

let uninstall: (() => void) | undefined;
afterEach(() => { uninstall?.(); uninstall = undefined; });

const slowQuery = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 400000) SELECT count(*) AS n FROM c";

it("reports a slow statement with its SQL, and stays silent for fast ones", () => {
  const lines: string[] = [];
  uninstall = installSqlDiagnostics({ slowMs: 5, stallMs: 60_000, log: line => lines.push(line) });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t(a)"); db.prepare("INSERT INTO t VALUES (?)").run(1);
  expect(lines).toEqual([]);
  expect(db.prepare(slowQuery).get()).toEqual({ n: 400000 }); // results are untouched by the wrapper
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0])).toMatchObject({ event: "slow-sql", op: "get" });
  expect(lines[0]).toContain("WITH RECURSIVE");
  db.prepare(slowQuery).get(); // same statement again within 5s: not repeated
  expect(lines).toHaveLength(1);
});

it("reports a stalled event loop and restores the original methods when removed", async () => {
  const lines: string[] = [];
  uninstall = installSqlDiagnostics({ slowMs: 60_000, stallMs: 50, windowMs: 100, log: line => lines.push(line) });
  await new Promise(resolve => setTimeout(resolve, 150)); // let the monitor take its first sample
  const until = performance.now() + 120; while (performance.now() < until) { /* block the loop */ }
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(lines.some(line => JSON.parse(line).event === "event-loop-stall")).toBe(true);
  const before = DatabaseSync.prototype.exec;
  uninstall(); uninstall = undefined;
  expect(DatabaseSync.prototype.exec).not.toBe(before);
});
