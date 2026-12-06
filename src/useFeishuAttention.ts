import { useEffect, useState } from "react";
import { feishuActivityEvent, onThreadEvent } from "./threadEvents";

/** Safety read while nothing signals a change (another device, a missed event). */
export const feishuAttentionIdleMs = 15 * 60_000;
/** Feishu tool events come in bursts (start, output, completion): read once they settle. */
export const feishuActivitySettleMs = 1_500;
/** Coming back to the tab reads again at most this often. */
const wakeMinGapMs = 30_000;

export function needsFeishuAuthorization(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  const identity = [record.tool, record.server, record.name].filter(value => typeof value === "string").join(" ");
  if (!/feishu_office|codex_feishu/.test(identity)) return false;
  // Never treat echoed prompts, shell commands or source code as an auth error.
  const text = JSON.stringify([record.error, record.result, record.output, record.aggregatedOutput, record.needsAuthorization === true ? { needsAuthorization: true } : null]);
  return /请先连接或重新授权自己的飞书账号|飞书授权未包含离线续期权限|需要重新授权|OAuth 申请范围并重新授权/.test(text)
    || /needsAuthorization(?:\\?"\s*:\s*)true/.test(text);
}

/**
 * Small authenticated local query; never contacts Feishu or executes a write.
 * Proposals only appear when a Feishu tool runs, so the page reads them when the thread
 * opens, shortly after a Feishu tool event or a handled proposal (threadEvents.ts), when the
 * tab becomes visible again, and otherwise every 15 minutes. It used to read every 5 s while
 * any turn ran and every minute otherwise, although Feishu was used a handful of times.
 */
export function useFeishuAttention(userId: string, threadId: string | undefined, onOpen: () => void) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount(0);
    if (!threadId) return;
    let disposed = false, inFlight = false, again = false, lastReadAt = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController(), seen = new Set<string>();
    const refresh = async (): Promise<void> => {
      if (disposed || document.hidden) return;
      if (inFlight) { again = true; return; }
      inFlight = true; lastReadAt = Date.now();
      try {
        const response = await fetch("/api/feishu/proposals", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const data = await response.json() as { proposals?: { id: string; threadId: string; status: string }[] };
        if (disposed) return;
        const pending = (data.proposals ?? []).filter(p => p.threadId === threadId && ["pending", "uncertain"].includes(p.status));
        setCount(pending.length);
        const fresh = pending.filter(p => !seen.has(p.id));
        for (const proposal of fresh) seen.add(proposal.id);
        if (fresh.length) onOpen();
      } catch { /* A temporary disconnect must not interrupt the conversation. */ }
      finally {
        inFlight = false;
        if (again && !disposed) { again = false; void refresh(); }
      }
    };
    const activity = () => { clearTimeout(settle); settle = setTimeout(() => void refresh(), feishuActivitySettleMs); };
    const wake = () => { if (Date.now() - lastReadAt >= wakeMinGapMs) void refresh(); };
    void refresh();
    const timer = setInterval(() => void refresh(), feishuAttentionIdleMs);
    window.addEventListener("focus", wake); document.addEventListener("visibilitychange", wake);
    const stopActivity = onThreadEvent(feishuActivityEvent, threadId, activity);
    return () => {
      disposed = true; controller.abort(); clearInterval(timer); clearTimeout(settle); stopActivity();
      window.removeEventListener("focus", wake); document.removeEventListener("visibilitychange", wake);
    };
  }, [userId, threadId, onOpen]);
  return count;
}
