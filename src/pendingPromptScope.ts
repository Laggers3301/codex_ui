export interface ScopedPendingPrompt {
  requestId: string;
  threadId: string | null;
}

/**
 * Pending (sent but not yet persisted) prompts are rendered per thread id, so a
 * prompt that already belongs to a conversation can never leak into another
 * project's view. Switching projects therefore only drops draft prompts that
 * have no thread yet and no request still waiting for its acknowledgement:
 * those can never be attached to a conversation again. Everything else is kept
 * and reconciled when its thread loads or its request is acknowledged, so a
 * just-sent message does not vanish from the other conversation.
 */
export function retainPendingPromptsOnProjectSwitch<T extends ScopedPendingPrompt>(
  entries: T[],
  isRequestInFlight: (requestId: string) => boolean
): T[] {
  const next = entries.filter((entry) => entry.threadId !== null || isRequestInFlight(entry.requestId));
  return next.length === entries.length ? entries : next;
}
