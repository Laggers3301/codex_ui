/**
 * Page-wide signals that let side panels refresh when something can actually have changed,
 * instead of polling on a timer: a turn ended (an agent may have created a schedule or a
 * Feishu proposal), or a Feishu tool ran or a proposal was handled.
 */
export const turnCompletedEvent = "codex:turn-completed";
export const feishuActivityEvent = "codex:feishu-activity";

type ThreadDetail = { threadId?: string | null };

function announce(name: string, threadId: string | null | undefined): void {
  try { window.dispatchEvent(new CustomEvent<ThreadDetail>(name, { detail: { threadId: threadId ?? null } })); } catch { /* never break the caller */ }
}

export const announceTurnCompleted = (threadId: string | null | undefined) => announce(turnCompletedEvent, threadId);
/** threadId null: not tied to one thread (e.g. a proposal handled in the Feishu panel). */
export const announceFeishuActivity = (threadId: string | null | undefined) => announce(feishuActivityEvent, threadId);

/** Calls `handler` for events about `threadId` and for events not tied to a thread. */
export function onThreadEvent(name: string, threadId: string, handler: () => void): () => void {
  const listener = (event: Event) => {
    const target = (event as CustomEvent<ThreadDetail>).detail?.threadId;
    if (!target || target === threadId) handler();
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

/** Tool identities of the Feishu office MCP server. */
export function isFeishuTool(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  return /feishu_office|codex_feishu/.test([record.tool, record.server, record.name].filter(value => typeof value === "string").join(" "));
}
