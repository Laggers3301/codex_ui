import { useEffect, useRef } from "react";

/**
 * /api/codex/account-pool answers from the server snapshot at once and re-reads accounts in
 * the background (`refreshing: true`). While that is the case, read the snapshot again shortly
 * so the panel picks up the new figures. Bounded, so a stuck upstream cannot poll forever;
 * every new snapshot (`snapshotVersion`) re-arms one timer.
 */
export function useAccountPoolFollowUp(refreshing: boolean, snapshotVersion: string | undefined, read: () => void, delayMs = 1500, maxReads = 20): void {
  const reads = useRef(0);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    if (!refreshing) { reads.current = 0; return; }
    if (reads.current >= maxReads) return;
    const timer = window.setTimeout(() => { reads.current += 1; readRef.current(); }, delayMs);
    return () => window.clearTimeout(timer);
  }, [refreshing, snapshotVersion, delayMs, maxReads]);
}
