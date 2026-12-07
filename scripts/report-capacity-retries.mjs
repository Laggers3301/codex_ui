#!/usr/bin/env node
// Summary of the capacity fast-retry log, to judge whether switching accounts gets turns through.
//
//   node scripts/report-capacity-retries.mjs [--days 7] [--file PATH] [--json]
//
// Reads <data>/capacity-retries.jsonl and its rotations (.1 … .4), written by the backend
// (backend/server/capacityRetryLog.ts); <data> is $CODEX_WEB_DATA_DIR or data/backend next to
// this script. Read-only. Prints, for same-account and switched retries: attempts, outcomes and
// the success rate (connected / connected + capacity_again + failed) with a 95% Wilson interval,
// then the same split per attempt number, per failing account and per switch reason, how often a
// due switch found no account, and the prompt-cache hit of each continuation's first request.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const DAY_MS = 24 * 60 * 60_000;

export function parseArgs(argv) {
  const options = { days: 7, file: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--days") options.days = Number(argv[++index]);
    else if (arg === "--file") options.file = argv[++index];
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isFinite(options.days) || options.days <= 0) throw new Error("--days needs a positive number");
  return options;
}

export function readRecords(file, since, files = 5) {
  const records = [];
  for (let index = files - 1; index >= 0; index -= 1) {
    const name = index ? `${file}.${index}` : file;
    let text;
    try { text = fs.readFileSync(name, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const record = JSON.parse(line);
        if (typeof record.at === "number" && record.at >= since) records.push(record);
      } catch { /* torn line */ }
    }
  }
  return records;
}

/** 95% Wilson score interval for k successes out of n. */
export function wilson(k, n) {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + z * z / n;
  const centre = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const emptyPath = () => ({ attempts: 0, connected: 0, capacityAgain: 0, failed: 0, other: 0 });
function count(bucket, outcome) {
  bucket.attempts += 1;
  if (outcome === "connected") bucket.connected += 1;
  else if (outcome === "capacity_again") bucket.capacityAgain += 1;
  else if (outcome === "failed" || outcome === "start_failed" || outcome === "interrupt_failed") bucket.failed += 1;
  else bucket.other += 1;
}
function finish(bucket) {
  const decided = bucket.connected + bucket.capacityAgain + bucket.failed;
  return { ...bucket, decided, successRate: decided ? bucket.connected / decided : null, interval: wilson(bucket.connected, decided) };
}

export function summarize(records) {
  const paths = { same: emptyPath(), switched: emptyPath() };
  const byAttempt = new Map(), byAccount = new Map(), byReason = new Map();
  const usage = { same: [], switched: [] };
  let unavailable = 0, switchFailed = 0;
  for (const record of records) {
    if (record.type === "first_usage") {
      usage[record.switch === "switched" ? "switched" : "same"].push(record);
      continue;
    }
    if (record.type !== "fast_retry") continue;
    const side = record.switch === "switched" ? "switched" : "same";
    count(paths[side], record.outcome);
    const attemptKey = `${record.attempt}:${side}`;
    if (!byAttempt.has(attemptKey)) byAttempt.set(attemptKey, emptyPath());
    count(byAttempt.get(attemptKey), record.outcome);
    const accountKey = `${record.accountId}:${side}`;
    if (!byAccount.has(accountKey)) byAccount.set(accountKey, emptyPath());
    count(byAccount.get(accountKey), record.outcome);
    if (side === "switched") {
      const reason = record.switchReason ?? "unknown";
      if (!byReason.has(reason)) byReason.set(reason, emptyPath());
      count(byReason.get(reason), record.outcome);
    }
    if (record.failover === "unavailable") unavailable += 1;
    if (record.failover === "failed") switchFailed += 1;
  }
  const usageSummary = list => {
    const input = list.reduce((sum, entry) => sum + (entry.inputTokens ?? 0), 0);
    const cached = list.reduce((sum, entry) => sum + (entry.cachedInputTokens ?? 0), 0);
    return { requests: list.length, inputTokens: input, cachedInputTokens: cached, cacheHitRate: input ? cached / input : null,
      averageInputTokens: list.length ? Math.round(input / list.length) : null };
  };
  const keyed = (map, name) => [...map].map(([key, bucket]) => { const [first, side] = key.split(":"); return { [name]: first, switch: side, ...finish(bucket) }; })
    .sort((left, right) => String(left[name]).localeCompare(String(right[name]), "en", { numeric: true }) || left.switch.localeCompare(right.switch));
  return {
    same: finish(paths.same), switched: finish(paths.switched),
    switches: paths.switched.attempts, unavailable, switchFailed,
    byAttempt: keyed(byAttempt, "attempt"), byAccount: keyed(byAccount, "accountId"),
    byReason: [...byReason].map(([reason, bucket]) => ({ reason, ...finish(bucket) })),
    firstUsage: { same: usageSummary(usage.same), switched: usageSummary(usage.switched) }
  };
}

const pct = value => value === null || value === undefined ? "—" : `${(value * 100).toFixed(1)}%`;
const interval = value => value ? `[${pct(value[0])}, ${pct(value[1])}]` : "";
const row = (label, bucket) => `${label.padEnd(22)} ${String(bucket.attempts).padStart(5)} ${String(bucket.connected).padStart(6)} ${String(bucket.capacityAgain).padStart(6)} ${String(bucket.failed).padStart(5)} ${String(bucket.other).padStart(5)}  ${pct(bucket.successRate).padStart(6)} ${interval(bucket.interval)}`;

export function formatReport(summary, { days, file, records }) {
  const header = `${"".padEnd(22)} ${"次数".padStart(4)} ${"接通".padStart(4)} ${"再容量".padStart(3)} ${"失败".padStart(3)} ${"其他".padStart(3)}  ${"接通率".padStart(4)} 95% 区间`;
  const lines = [
    `容量快速重试 · 近 ${days} 天 · ${records} 条记录 · ${file}`,
    "",
    header,
    row("同账号重试", summary.same),
    row("换号重试", summary.switched),
    "",
    `换号 ${summary.switches} 次；应换号但无可用账号 ${summary.unavailable} 次；换号失败后留在原账号 ${summary.switchFailed} 次`,
    "",
    "按第几次重试：", header,
    ...summary.byAttempt.map(entry => row(`第 ${entry.attempt} 次 · ${entry.switch === "switched" ? "换号" : "同账号"}`, entry)),
    "",
    "按出错账号：", header,
    ...summary.byAccount.map(entry => row(`${entry.accountId} · ${entry.switch === "switched" ? "换号" : "同账号"}`, entry)),
    "",
    "换号原因：", header,
    ...summary.byReason.map(entry => row(entry.reason, entry)),
    "",
    "续跑首个请求的缓存命中：",
    ...["same", "switched"].map(side => {
      const usage = summary.firstUsage[side];
      return `  ${side === "same" ? "同账号" : "换号"}：${usage.requests} 次，平均输入 ${usage.averageInputTokens ?? "—"} token，缓存命中 ${pct(usage.cacheHitRate)}`;
    })
  ];
  return lines.join("\n");
}

export function main(argv = process.argv.slice(2), now = Date.now()) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("node scripts/report-capacity-retries.mjs [--days 7] [--file PATH] [--json]");
    return 0;
  }
  const dataDir = process.env.CODEX_WEB_DATA_DIR || path.resolve(scriptDir, "..", "data", "backend");
  const file = options.file ?? path.join(dataDir, "capacity-retries.jsonl");
  const records = readRecords(file, now - options.days * DAY_MS);
  const summary = summarize(records);
  console.log(options.json ? JSON.stringify({ days: options.days, file, records: records.length, ...summary }, null, 2)
    : formatReport(summary, { days: options.days, file, records: records.length }));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; }
}
