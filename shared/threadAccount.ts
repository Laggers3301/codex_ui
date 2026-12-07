// Which account a conversation runs on, and why it moved. Shared verbatim by the
// backend (thread list / detail payloads, branch names) and the frontend (sidebar,
// header, timeline notices).

/** Labels of providers that are not pool accounts but still name a conversation's runtime. */
export const PROVIDER_ACCOUNT_LABELS: readonly string[] = ["ReClaude"];

export interface ThreadAccountTag {
  id: string;
  /** Full account label, e.g. "260707" or "ReClaude". */
  label: string;
  /** What the sidebar and header show: the last four digits of a six-digit label, the label otherwise. */
  shortLabel: string;
}

/** Why the capacity fast retry moved a conversation to another account. */
export type ThreadAccountSwitchReason = "consecutive_failures" | "account_evidence";

/** One automatic account switch, as stored in thread_account_switches. */
export interface ThreadAccountSwitch {
  id: number;
  at: number;
  /** The turn that was interrupted on the old account; the continuation follows it. */
  turnId: string | null;
  reason: ThreadAccountSwitchReason;
  from: ThreadAccountTag;
  to: ThreadAccountTag;
  /** Which fast retry of the turn moved it (1-based). */
  attempt?: number;
  /** "at capacity" answers the old account gave this turn before the switch. */
  failures?: number;
  /** account_evidence only: the 15-minute failure rates that justified the switch. */
  evidence?: { sourceFailureRate: number; sourceSamples: number; targetFailureRate: number; targetSamples: number };
}

export function accountShortLabel(label: string): string {
  const value = label.trim();
  return /^\d{6}$/.test(value) ? value.slice(-4) : value;
}

export function threadAccountTag(id: string, label: string | null | undefined): ThreadAccountTag {
  const full = label?.trim() || id;
  return { id, label: full, shortLabel: accountShortLabel(full) };
}

/**
 * The title to show for a conversation: a trailing " - <label>" naming a known account
 * (short or full label, or a provider such as ReClaude) is dropped, because the account
 * tag already says where the conversation runs and the suffix goes stale once it moves.
 * Anything else stays, so "Model - 2026" keeps its year unless 2026 really is an account.
 * The stored name is never changed.
 */
export function stripAccountTitleSuffix(title: string, labels: Iterable<string | null | undefined>): string {
  const known = new Set<string>(PROVIDER_ACCOUNT_LABELS);
  for (const label of labels) {
    const value = label?.trim();
    if (!value) continue;
    known.add(value);
    known.add(accountShortLabel(value));
  }
  for (const label of [...known].sort((left, right) => right.length - left.length)) {
    const suffix = ` - ${label}`;
    if (!title.endsWith(suffix)) continue;
    const base = title.slice(0, -suffix.length).trimEnd();
    if (base) return base;
  }
  return title;
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Why the switch happened, without the destination ("连续 4 次容量不足"). */
export function accountSwitchReasonText(entry: Pick<ThreadAccountSwitch, "reason" | "failures" | "attempt" | "evidence" | "to">): string {
  if (entry.reason === "account_evidence" && entry.evidence) {
    return `近 15 分钟该模型容量失败率 ${percent(entry.evidence.sourceFailureRate)}，${entry.to.label} 为 ${percent(entry.evidence.targetFailureRate)}`;
  }
  if (entry.reason === "account_evidence") return "近 15 分钟该模型在此账号上容量失败明显偏多";
  const failures = entry.failures ?? entry.attempt;
  return failures ? `连续 ${failures} 次容量不足` : "连续容量不足";
}

/** Timeline divider at the switch: "以下由 261125 继续（260831 连续 4 次容量不足）". */
export function accountSwitchNoticeText(entry: ThreadAccountSwitch): string {
  return `以下由 ${entry.to.label} 继续（${entry.from.label} ${accountSwitchReasonText(entry)}）`;
}
