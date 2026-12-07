import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, RefreshCcw } from "lucide-react";
import { canCreateWebMember } from "../shared/memberManagement";
import "./adminDiagnostics.css";

// Mirrors GET /api/admin/diagnostics (backend/server/adminDiagnostics.ts).
export interface HealthCounts { capacity: number; otherRetry: number; success: number }
export interface RouteRow { route: string; n: number; err5xx: number; totalS: number; avgMs: number; p50LeMs: number; p95LeMs: number; maxMs: number }
export interface SlowSqlGroup { op: string; sql: string; count: number; maxMs: number; avgMs: number; lastAt: number }
export interface FastRetrySummary { attempts: number; connected: number; capacityAgain: number; failed: number; other: number; pending: number; successRate: number | null }
export interface RetryPathSummary { attempts: number; connected: number; capacityAgain: number; failed: number; other: number; successRate: number | null }
/** Same-account vs switched fast retries from the durable log (backend capacityRetryLog.ts). */
export interface RetrySwitchWindow {
  same: RetryPathSummary; switched: RetryPathSummary; switches: number; unavailable: number;
  firstUsage: Record<"same" | "switched", { requests: number; inputTokens: number; cachedInputTokens: number; cacheHitRate: number | null }>;
}
export interface AdminDiagnostics {
  generatedAt: number;
  process: { pid: number; startedAt: number; uptimeS: number; rssBytes: number; heapUsedBytes: number; nodeVersion: string };
  thresholds: { loopStallMs: number; slowSqlMs: number };
  eventLoop: {
    last1h: { count: number; maxMs: number; lastAt: number | null };
    last24h: { count: number; maxMs: number; lastAt: number | null };
    recent: Array<{ at: number; maxMs: number; p99Ms: number }>;
  };
  routes: { last1h: { since: number; rows: RouteRow[] }; last24h: { since: number; rows: RouteRow[] } };
  slowSql: { last1h: { total: number; groups: SlowSqlGroup[] }; last24h: { total: number; groups: SlowSqlGroup[] } };
  upstream: {
    refreshedAt: number | null; scanning: boolean;
    accounts: Array<{
      accountId: string; label: string; kind: string; enabled: boolean; available: boolean; error: string | null;
      last15m: HealthCounts; last1h: HealthCounts; last24h: HealthCounts;
      capacityRatio15m: number | null; capacityRatio24h: number | null;
      lastCapacityAt: number | null; lastSuccessAt: number | null; coverageFrom: number | null; scannedAt: number | null; complete: boolean;
    }>;
    recentRetries: Array<{ at: number; accountId: string; turnId: string; kind: string; retries: number | null; maxRetries: number | null; delayMs: number | null; capacity: boolean }>;
  };
  autoInterrupts: {
    last24hCount: number;
    recent: Array<{ at: number; userId: string; accountId: string | null; threadId: string; turnId: string; code: string; silentForMs: number; phase: string; lastProgressMethod?: string | null; upstreamRetry?: string; compactError?: string }>;
  };
  turnFailures: Array<{ at: number; userId: string; accountId: string | null; threadId: string; turnId: string; code: string; title: string }>;
  /** Absent from servers without capacity fast retry. */
  fastRetries?: {
    enabled: boolean;
    last1h: FastRetrySummary; last24h: FastRetrySummary;
    recent: Array<{ at: number; accountId: string; userId: string; threadId: string; turnId: string; attempt: number; maxAttempts: number; waitMs: number; serverDelayMs: number | null; outcome: string; newTurnId?: string; resolvedAt?: number;
      switch?: "same" | "switched"; targetAccountId?: string; failover?: "unavailable" | "failed" }>;
    /** Absent from servers before account-switch accounting. */
    failoverEnabled?: boolean;
    byAccountSwitch?: { last24h: RetrySwitchWindow; last7d: RetrySwitchWindow };
  };
  files: {
    sampledAt: number;
    disk: { path: string; totalBytes: number; freeBytes: number } | null;
    data: Array<{ name: string; path: string; bytes: number; walBytes: number; modifiedAt: number | null }>;
    accounts: Array<{ accountId: string; logsBytes: number; logsWalBytes: number; otherSqliteBytes: number }>;
  };
}

export async function fetchAdminDiagnostics(signal: AbortSignal): Promise<AdminDiagnostics> {
  const response = await fetch("/api/admin/diagnostics", { signal, cache: "no-store", credentials: "same-origin" });
  const body = await response.json().catch(() => ({})) as { data?: AdminDiagnostics; error?: string };
  if (!response.ok || !body.data) throw new Error(body.error ?? `读取诊断数据失败（HTTP ${response.status}）`);
  return body.data;
}

const bytes = (value: number) => {
  const power = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : value >= 1024 ? 1 : 0;
  return `${(value / 1024 ** power).toFixed(power ? 1 : 0)} ${["B", "KiB", "MiB", "GiB"][power]}`;
};
const ms = (value: number) => value >= 10_000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)} s` : `${Math.round(value)} ms`;
const minutes = (value: number) => value >= 3_600_000 ? `${(value / 3_600_000).toFixed(1)} 小时` : `${Math.max(1, Math.round(value / 60_000))} 分钟`;
const percent = (value: number | null) => value === null ? "—" : `${Math.round(value * 100)}%`;
function ago(at: number | null, now: number): string {
  if (!at) return "—";
  const delta = Math.max(0, now - at);
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`;
  return new Date(at).toLocaleString();
}
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const shortId = (value: string) => value.length > 12 ? `${value.slice(0, 8)}…` : value;
const INTERRUPT_LABELS: Record<string, string> = { upstream_capacity: "上游容量不足", compact_failed: "压缩失败", stalled_turn: "长时间无进展" };
const retryPathText = (summary: RetryPathSummary) => {
  const decided = summary.connected + summary.capacityAgain + summary.failed;
  return decided ? `${percent(summary.successRate)}（${summary.connected}/${decided}）` : summary.attempts ? `— （${summary.attempts} 次未有结论）` : "—";
};
const tone = (ratio: number | null) => ratio === null ? "" : ratio >= 0.4 ? " bad" : ratio >= 0.15 ? " warn" : " ok";
const FAST_RETRY_OUTCOMES: Record<string, string> = {
  pending: "进行中", connected: "已接上", capacity_again: "再次容量不足", failed: "续跑出错", start_failed: "未能接上", interrupt_failed: "中断未生效",
  stopped: "用户已停止", preempted: "被其他轮次取代", turn_completed: "原轮已自行完成"
};
const fastRetryTone = (outcome: string) => outcome === "connected" ? "ok" : outcome === "pending" ? undefined : ["capacity_again", "failed", "start_failed", "interrupt_failed"].includes(outcome) ? "warn" : undefined;

interface EventRow { key: string; at: number; label: string; tone?: string; accountId: string | null; userId: string | null; detail: string; title?: string; session?: string }

/** One time-ordered list from auto-interrupts, final upstream failures and live retry records. */
export function recentEvents(data: AdminDiagnostics, limit = 40): EventRow[] {
  const rows: EventRow[] = [
    ...data.autoInterrupts.recent.map(item => ({
      key: `i:${item.turnId}`, at: item.at, label: `自动中断：${INTERRUPT_LABELS[item.code] ?? item.code}`, tone: "bad",
      accountId: item.accountId, userId: item.userId, detail: `静默 ${minutes(item.silentForMs)}${item.upstreamRetry ? ` · 重试 ${item.upstreamRetry}` : ""}`,
      title: item.compactError ?? `${item.phase}${item.lastProgressMethod ? ` · ${item.lastProgressMethod}` : ""}`, session: `${item.threadId} / ${item.turnId}`
    })),
    ...data.turnFailures.map(item => ({
      key: `f:${item.turnId}`, at: item.at, label: item.title, tone: "bad", accountId: item.accountId, userId: item.userId,
      detail: item.code, session: `${item.threadId} / ${item.turnId}`
    })),
    ...data.upstream.recentRetries.map(item => ({
      key: `r:${item.turnId}:${item.at}:${item.retries}`, at: item.at, label: item.capacity ? "上游容量不足，等待重试" : item.kind === "compact" ? "压缩重试" : "上游重试",
      tone: item.capacity ? "warn" : undefined, accountId: item.accountId, userId: null,
      detail: `${item.retries ?? "?"}/${item.maxRetries ?? "?"}${item.delayMs === null ? "" : ` · 等待 ${ms(item.delayMs)}`}`, session: `turn ${item.turnId}`
    })),
    ...(data.fastRetries?.recent ?? []).map(item => ({
      key: `q:${item.turnId}:${item.attempt}`, at: item.at, label: `快速重试 ${item.attempt}/${item.maxAttempts}${item.switch === "switched" ? `（换到 ${item.targetAccountId ?? "其他账号"}）` : item.failover === "unavailable" ? "（无可换账号）" : ""}：${FAST_RETRY_OUTCOMES[item.outcome] ?? item.outcome}`,
      tone: fastRetryTone(item.outcome), accountId: item.accountId, userId: item.userId,
      detail: `${ms(item.waitMs)} 后中断${item.serverDelayMs === null ? "" : ` · 原需等待 ${ms(item.serverDelayMs)}`}`,
      session: `${item.threadId} / ${item.turnId}${item.newTurnId ? ` → ${item.newTurnId}` : ""}`
    }))
  ];
  return rows.sort((left, right) => right.at - left.at).slice(0, limit);
}

/** Account-menu entry; renders nothing for non-administrators. */
export function AdminDiagnosticsButton({ userId, onClick }: { userId: string; onClick: () => void }) {
  if (!canCreateWebMember(userId)) return null;
  return <button className="adminDiagnosticsButton" type="button" data-mobile-sidebar-dismiss="true" onClick={onClick} aria-label="系统诊断" title="管理员：事件循环、接口耗时、上游容量与自动中断">
    <span className="v2MenuIcon"><Activity size={14} /></span><span>系统诊断</span>
  </button>;
}

function Tile({ label, value, detail, state = "" }: { label: string; value: string; detail?: string; state?: string }) {
  return <div className={`adminDiagTile${state}`}><span>{label}</span><strong>{value}</strong>{detail ? <small>{detail}</small> : null}</div>;
}

/** Panel body: can be placed in a dialog (AdminDiagnosticsDialog) or any container. */
export function AdminDiagnosticsPanel({ onClose }: { onClose?: () => void }) {
  const [data, setData] = useState<AdminDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState<"1h" | "24h">("1h");
  const controller = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    fetchAdminDiagnostics(request.signal)
      .then(result => { if (!request.signal.aborted) { setData(result); setError(null); } })
      .catch(caught => { if (!request.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught)); })
      .finally(() => { if (controller.current === request) { controller.current = null; setLoading(false); } });
  }, []);
  useEffect(() => { load(); return () => controller.current?.abort(); }, [load]);

  const now = data?.generatedAt ?? Date.now();
  const loop = data ? (range === "1h" ? data.eventLoop.last1h : data.eventLoop.last24h) : null;
  const routes = data ? (range === "1h" ? data.routes.last1h : data.routes.last24h) : null;
  const sql = data ? (range === "1h" ? data.slowSql.last1h : data.slowSql.last24h) : null;
  const capacity15 = data?.upstream.accounts.reduce((sum, account) => sum + account.last15m.capacity, 0) ?? 0;
  const success15 = data?.upstream.accounts.reduce((sum, account) => sum + account.last15m.success, 0) ?? 0;
  const ratio15 = capacity15 + success15 ? capacity15 / (capacity15 + success15) : null;
  const rangeLabel = range === "1h" ? "近 1 小时" : "近 24 小时";
  const events = data ? recentEvents(data) : [];
  const fast = data?.fastRetries ? (range === "1h" ? data.fastRetries.last1h : data.fastRetries.last24h) : null;
  const fastDecided = fast ? fast.connected + fast.capacityAgain + fast.failed : 0;

  return <section className="adminDiagnosticsPanel" aria-label="系统诊断">
    <header className="adminDiagHeader">
      <div>
        <h2 id="admin-diagnostics-title">系统诊断</h2>
        <p>{data ? `PID ${data.process.pid} · 已运行 ${minutes(data.process.uptimeS * 1000)} · RSS ${bytes(data.process.rssBytes)} · 采样 ${new Date(data.generatedAt).toLocaleTimeString()}` : loading ? "正在读取…" : ""}</p>
      </div>
      <div className="adminDiagActions">
        <div className="adminDiagRange" role="group" aria-label="统计时间范围">
          <button type="button" aria-pressed={range === "1h"} onClick={() => setRange("1h")}>1 小时</button>
          <button type="button" aria-pressed={range === "24h"} onClick={() => setRange("24h")}>24 小时</button>
        </div>
        <button type="button" className="adminDiagIcon" onClick={load} disabled={loading} aria-label="刷新诊断数据" title="刷新"><RefreshCcw size={15} className={loading ? "spinning" : undefined} /></button>
        {onClose ? <button type="button" className="adminDiagIcon" onClick={onClose} aria-label="关闭系统诊断" title="关闭">×</button> : null}
      </div>
    </header>
    {error ? <p className="adminDiagError" role="alert">{error}{data ? "（显示上次数据）" : ""}</p> : null}
    {data && loop && routes && sql ? <>
      <div className="adminDiagTiles">
        <Tile label={`事件循环卡顿 · ${rangeLabel}`} value={`${loop.count} 次`} detail={loop.count ? `最长 ${ms(loop.maxMs)} · ${ago(loop.lastAt, now)}` : `阈值 ≥ ${data.thresholds.loopStallMs} ms`} state={loop.maxMs >= 3000 ? " bad" : loop.count ? " warn" : " ok"} />
        <Tile label={`慢 SQL · ${rangeLabel}`} value={`${sql.total} 条`} detail={`阈值 ≥ ${data.thresholds.slowSqlMs} ms，同语句 5 秒内只记一次`} state={sql.total ? " warn" : " ok"} />
        <Tile label="自动中断 · 近 24 小时" value={`${data.autoInterrupts.last24hCount} 次`} detail={data.autoInterrupts.recent[0] ? `最近 ${ago(data.autoInterrupts.recent[0].at, now)}` : "进程启动后无记录"} state={data.autoInterrupts.last24hCount ? " warn" : " ok"} />
        <Tile label="上游容量不足 · 近 15 分钟" value={`${capacity15} 次`} detail={`成功采样 ${success15} 次 · 失败占比 ${percent(ratio15)}`} state={tone(ratio15)} />
        {fast ? <Tile label={`快速重试成功率 · ${rangeLabel}`} value={percent(fast.successRate)}
          detail={!data.fastRetries!.enabled ? "已关闭（CODEX_WEB_CAPACITY_FAST_RETRY=0）" : fast.attempts ? `接上 ${fast.connected}/${fastDecided} · 再次容量不足 ${fast.capacityAgain}${fast.pending ? ` · 进行中 ${fast.pending}` : ""}` : "暂无快速重试"}
          state={fast.successRate === null ? "" : fast.successRate >= 0.5 ? " ok" : fast.successRate >= 0.3 ? " warn" : " bad"} /> : null}
      </div>
      <div className="adminDiagGrid">
        <article className="adminDiagCard upstream">
          <h3>上游账号（codex 日志库）<small>{data.upstream.scanning ? "扫描中…" : data.upstream.refreshedAt ? `统计于 ${ago(data.upstream.refreshedAt, now)}，最多每 30 秒更新` : ""}</small></h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>账号</th><th>15 分钟 容量不足 / 成功</th><th>占比</th><th>24 小时 容量不足 / 成功</th><th>占比</th><th>其他重试 24h</th><th>最近容量不足</th><th>最近成功</th></tr></thead>
            <tbody>{data.upstream.accounts.map(account => <tr key={account.accountId} className={account.enabled ? undefined : "muted"}>
              <td title={account.error ?? account.kind}>{account.label}{account.kind !== "chatgpt" ? <em> API</em> : null}{!account.available ? <em className="adminDiagBadge">{account.error ?? "未读取"}</em> : !account.complete ? <em className="adminDiagBadge">补扫中</em> : null}</td>
              <td>{account.last15m.capacity} / {account.last15m.success}</td>
              <td className={`num${tone(account.capacityRatio15m)}`}>{percent(account.capacityRatio15m)}</td>
              <td>{account.last24h.capacity} / {account.last24h.success}</td>
              <td className={`num${tone(account.capacityRatio24h)}`}>{percent(account.capacityRatio24h)}</td>
              <td>{account.last24h.otherRetry}</td>
              <td>{ago(account.lastCapacityAt, now)}</td>
              <td>{ago(account.lastSuccessAt, now)}</td>
            </tr>)}</tbody>
          </table></div>
        </article>
        {data.fastRetries?.byAccountSwitch ? <article className="adminDiagCard retrySwitch">
          <h3>快速重试：同账号 vs 换号<small>{data.fastRetries.failoverEnabled === false ? "容量不足时留在原账号重试（CODEX_WEB_CAPACITY_FAILOVER=1 可开启换号）· 接通 / 有结论 · 持久记录" : "接通 / 有结论（接通、再次容量不足或失败）· 持久记录"}</small></h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>范围</th><th>同账号重试</th><th>换号重试</th><th>换号次数</th><th>无可换账号</th><th>首请求缓存命中 同 / 换</th></tr></thead>
            <tbody>{([["近 24 小时", data.fastRetries.byAccountSwitch.last24h], ["近 7 天", data.fastRetries.byAccountSwitch.last7d]] as const).map(([label, window]) => <tr key={label}>
              <td>{label}</td>
              <td>{retryPathText(window.same)}</td>
              <td>{retryPathText(window.switched)}</td>
              <td>{window.switches}</td>
              <td className={window.unavailable ? "num warn" : "num"}>{window.unavailable}</td>
              <td>{percent(window.firstUsage.same.cacheHitRate)} / {percent(window.firstUsage.switched.cacheHitRate)}</td>
            </tr>)}</tbody>
          </table></div>
        </article> : null}
        <article className="adminDiagCard routes">
          <h3>接口耗时 · {rangeLabel}<small>自 {new Date(routes.since).toLocaleTimeString()} 起，按总耗时排序</small></h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>路由</th><th>次数</th><th>5xx</th><th>P95 ≤</th><th>最大</th><th>总耗时</th></tr></thead>
            <tbody>{routes.rows.slice(0, 15).map(row => <tr key={row.route}>
              <td className="code" title={row.route}>{row.route}</td><td>{row.n}</td><td className={row.err5xx ? "num bad" : "num"}>{row.err5xx}</td>
              <td className={row.p95LeMs >= 3000 ? "num bad" : row.p95LeMs >= 1000 ? "num warn" : "num"}>{ms(row.p95LeMs)}</td><td>{ms(row.maxMs)}</td><td>{row.totalS} s</td>
            </tr>)}</tbody>
          </table>{routes.rows.length ? null : <p className="adminDiagEmpty">暂无请求记录。</p>}</div>
        </article>
        <article className="adminDiagCard sql">
          <h3>慢 SQL 归类 · {rangeLabel}</h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>语句</th><th>次数</th><th>最大</th><th>平均</th><th>最近</th></tr></thead>
            <tbody>{sql.groups.map(group => <tr key={`${group.op}:${group.sql}`}>
              <td className="code" title={group.sql}><b>{group.op}</b> {group.sql}</td><td>{group.count}</td>
              <td className={group.maxMs >= 1000 ? "num bad" : "num"}>{ms(group.maxMs)}</td><td>{ms(group.avgMs)}</td><td>{ago(group.lastAt, now)}</td>
            </tr>)}</tbody>
          </table>{sql.groups.length ? null : <p className="adminDiagEmpty">暂无慢 SQL。</p>}</div>
        </article>
        <article className="adminDiagCard events">
          <h3>最近事件<small>自动中断 · 最终失败 · 上游重试 · 快速重试</small></h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>时间</th><th>事件</th><th>账号</th><th>用户</th><th>详情</th><th>会话</th></tr></thead>
            <tbody>{events.map(item => <tr key={item.key}>
              <td>{clock(item.at)}</td><td className={item.tone}>{item.label}</td><td>{item.accountId ?? "—"}</td><td>{item.userId ?? "—"}</td>
              <td title={item.title}>{item.detail}</td><td className="code" title={item.session}>{item.session ? shortId(item.session) : "—"}</td>
            </tr>)}</tbody>
          </table>{events.length ? null : <p className="adminDiagEmpty">进程启动后没有自动中断、上游失败或重试。</p>}</div>
        </article>
        <article className="adminDiagCard files">
          <h3>数据库与日志体积<small>{data.files.disk ? `数据盘可用 ${bytes(data.files.disk.freeBytes)} / ${bytes(data.files.disk.totalBytes)}` : ""}</small></h3>
          <div className="adminDiagTable"><table>
            <thead><tr><th>文件</th><th>大小</th><th>WAL</th></tr></thead>
            <tbody>
              {data.files.data.map(file => <tr key={file.path}><td className="code" title={file.path}>{file.name}</td><td>{bytes(file.bytes)}</td><td className={file.walBytes >= 512 * 1024 ** 2 ? "num warn" : "num"}>{bytes(file.walBytes)}</td></tr>)}
              {data.files.accounts.map(account => <tr key={`a:${account.accountId}`}><td className="code" title="logs_2.sqlite；其他 sqlite 合计见悬停">{account.accountId} · logs_2</td>
                <td title={`其他 sqlite 合计 ${bytes(account.otherSqliteBytes)}`}>{bytes(account.logsBytes)}</td><td>{bytes(account.logsWalBytes)}</td></tr>)}
            </tbody>
          </table></div>
        </article>
      </div>
    </> : !error ? <p className="adminDiagEmpty">正在读取诊断数据…</p> : null}
  </section>;
}

/** Modal wrapper with the same backdrop/closing conventions as the user-management dialog. */
export function AdminDiagnosticsDialog({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault(); event.stopPropagation(); onClose();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [onClose]);
  return <div className={`modalBackdrop uiExitLayer${closing ? " uiClosing" : ""}`} role="presentation" aria-hidden={closing} inert={closing}
    onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="settingsDialog adminDiagnosticsDialog" role="dialog" aria-modal="true" aria-labelledby="admin-diagnostics-title">
      <AdminDiagnosticsPanel onClose={onClose} />
    </div>
  </div>;
}
