import { useEffect, useMemo, useState } from "react";
import { Bell, X } from "lucide-react";
import "./longTurnNotify.css";

/** A turn running this long gets the offer to be notified when it finishes. */
export const longTurnNotifyAfterMs = 180_000;
/** Closing the offer hides it for this long, per user. */
export const longTurnNotifySnoozeMs = 7 * 24 * 60 * 60_000;

const storageKey = (userId: string) => `codex-web-long-turn-notify:${userId}`;
type Saved = { dismissedAt?: number; declined?: boolean };

function readSaved(userId: string): Saved {
  try {
    const value = JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? "null") as Saved | null;
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
}

/** Closed within the last 7 days, or the browser refused notifications for this user. */
export function longTurnNotifySuppressed(userId: string, now = Date.now()): boolean {
  const saved = readSaved(userId);
  return saved.declined === true || (typeof saved.dismissedAt === "number" && now - saved.dismissedAt < longTurnNotifySnoozeMs);
}

export function rememberLongTurnNotify(userId: string, outcome: "dismissed" | "declined", now = Date.now()): void {
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(outcome === "declined" ? { ...readSaved(userId), declined: true } : { ...readSaved(userId), dismissedAt: now }));
  } catch { /* Storage disabled: the offer is simply hidden for this page. */ }
}

/** Web Push can be enabled here and the user has not refused it. */
export function canOfferPush(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
    && Notification.permission !== "denied";
}

const firstSeen = new Map<string, number>();
/** Turn start in ms: the history's startedAt (seconds or ms), else when this page first saw the turn. */
export function turnStartedAtMs(turnId: string, startedAt: number | null | undefined, now = Date.now()): number {
  if (typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0) return startedAt < 1e12 ? startedAt * 1000 : startedAt;
  if (!firstSeen.has(turnId)) {
    firstSeen.set(turnId, now);
    if (firstSeen.size > 200) firstSeen.delete(firstSeen.keys().next().value as string);
  }
  return firstSeen.get(turnId)!;
}

/**
 * Shown beside the run notice once a turn has run 3 minutes and this device has no
 * completion notifications. “完成后通知我” runs the existing opt-in (permission prompt and
 * push subscription); a refusal or an unsupported browser means no further offers, and
 * closing it hides it for 7 days.
 */
export function LongTurnNotifyHint({ userId, turnId, startedAt, pushEnabled, ready, onEnable }: {
  userId: string;
  turnId: string | null;
  startedAt: number | null | undefined;
  pushEnabled: boolean;
  /** The server has a push key. */
  ready: boolean;
  onEnable: () => Promise<void>;
}) {
  const start = useMemo(() => turnId ? turnStartedAtMs(turnId, startedAt) : 0, [turnId, startedAt]);
  const [now, setNow] = useState(() => Date.now());
  const [hidden, setHidden] = useState(() => longTurnNotifySuppressed(userId));
  const [busy, setBusy] = useState(false);
  useEffect(() => { setHidden(longTurnNotifySuppressed(userId)); }, [userId]);
  const eligible = Boolean(turnId) && !pushEnabled && !hidden && ready;
  useEffect(() => {
    if (!eligible) return;
    const remaining = start + longTurnNotifyAfterMs - Date.now();
    if (remaining <= 0) { setNow(Date.now()); return; }
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [eligible, start]);
  // The timer may fire late (background tabs); any render after the mark shows the offer.
  if (!eligible || !canOfferPush() || Math.max(now, Date.now()) - start < longTurnNotifyAfterMs) return null;
  const enable = async () => {
    setBusy(true);
    try { await onEnable(); } finally { setBusy(false); }
    const permission = "Notification" in window ? Notification.permission : "denied";
    if (permission === "denied") { rememberLongTurnNotify(userId, "declined"); setHidden(true); }
    else if (permission !== "granted") { rememberLongTurnNotify(userId, "dismissed"); setHidden(true); }
  };
  return (
    <div className="longTurnNotifyHint" role="status">
      <Bell size={14} aria-hidden="true" />
      <span>这一轮已运行超过 3 分钟。</span>
      <button className="longTurnNotifyEnable" type="button" disabled={busy} onClick={() => void enable()}>{busy ? "正在开启…" : "完成后通知我"}</button>
      <button className="longTurnNotifyClose" type="button" aria-label="关闭，7 天内不再提示" title="7 天内不再提示"
        onClick={() => { rememberLongTurnNotify(userId, "dismissed"); setHidden(true); }}><X size={13} aria-hidden="true" /></button>
    </div>
  );
}
