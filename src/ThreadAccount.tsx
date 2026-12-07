import { accountSwitchNoticeText, accountSwitchReasonText, threadAccountTag, type ThreadAccountSwitch, type ThreadAccountTag } from "../shared/threadAccount";
import type { CodexAccountPool } from "./types";
import "./threadAccount.css";

/** The account a conversation runs on, as a small tag (sidebar rows, header). */
export function ThreadAccountTagView({ account, className = "" }: { account: ThreadAccountTag | null | undefined; className?: string }) {
  if (!account) return null;
  return <span className={`threadAccountTag${className ? ` ${className}` : ""}`} title={`当前账号：${account.label}`} aria-label={`当前账号 ${account.label}`}>{account.shortLabel}</span>;
}

const clock = (at: number) => new Date(at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

/** Persistent divider after the turn that was interrupted on the old account. */
export function AccountSwitchNotice({ entry }: { entry: ThreadAccountSwitch }) {
  return <div className="accountSwitchNotice" role="note" data-account-switch={entry.id}>
    <span><span className="accountSwitchNoticeText">{accountSwitchNoticeText(entry)}</span><time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at)}</time></span>
  </div>;
}

/** Rows for the conversation status popover: the current account and every automatic switch. */
export function AccountSwitchHistory({ account, switches }: { account: ThreadAccountTag | null; switches: readonly ThreadAccountSwitch[] }) {
  if (!account && !switches.length) return null;
  return <>
    <dt>账号</dt><dd>{account?.label ?? "未知"}</dd>
    {switches.length ? <><dt>换号记录</dt><dd><ol className="accountSwitchHistory">
      {switches.map(entry => <li key={entry.id}><time>{clock(entry.at)}</time> {entry.from.label} → {entry.to.label}<small>{accountSwitchReasonText(entry)}</small></li>)}
    </ol></dd></> : null}
  </>;
}

/** Union by id, oldest first. */
export function mergeAccountSwitches(...lists: Array<readonly ThreadAccountSwitch[] | undefined>): ThreadAccountSwitch[] {
  const byId = new Map<number, ThreadAccountSwitch>();
  for (const list of lists) for (const entry of list ?? []) byId.set(entry.id, entry);
  return [...byId.values()].sort((left, right) => left.at - right.at || left.id - right.id);
}

/** Fallback for servers without the per-thread field: the account-pool read for the selected thread. */
export function poolThreadAccount(pool: CodexAccountPool | null | undefined): ThreadAccountTag | null {
  return pool?.currentThreadAccountId ? threadAccountTag(pool.currentThreadAccountId, pool.currentThreadAccountLabel) : null;
}

/** Every label a title suffix may name: pool accounts and the accounts seen on threads. */
export function knownAccountLabels(pool: CodexAccountPool | null | undefined, threads: ReadonlyArray<{ account?: ThreadAccountTag | null; accountSwitches?: readonly ThreadAccountSwitch[] }>,
  extra: ReadonlyArray<ThreadAccountTag | null | undefined> = []): string[] {
  const labels = new Set<string>();
  for (const account of pool?.accounts ?? []) labels.add(account.label);
  for (const thread of threads) {
    if (thread.account) labels.add(thread.account.label);
    for (const entry of thread.accountSwitches ?? []) { labels.add(entry.from.label); labels.add(entry.to.label); }
  }
  for (const account of extra) if (account) labels.add(account.label);
  return [...labels];
}
