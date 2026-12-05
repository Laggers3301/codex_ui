export type LiveResyncInput = {
  /** Turn this page believed was running before the snapshot arrived. */
  previousTurnId: string | undefined;
  /** Turn the server reports as running now. */
  snapshotTurnId: string | undefined;
  /** A prompt sent from this page is still waiting for its turn. */
  pending: boolean;
  /** The loaded history still shows an in-progress turn. */
  threadShowsRunningTurn: boolean;
  /**
   * The snapshot came with a new connection (hello), where events may have been
   * missed, or answers the request sent when a conversation is opened, whose
   * page may come from the 30 s cache.
   */
  reconnected: boolean;
};

/**
 * Whether the open conversation has to be re-read after a live-state snapshot.
 *
 * A turn that finished while the socket was away (a phone app in the background)
 * is gone from the snapshot, so "the page believed it was running" must be read
 * before the snapshot replaces that belief. Conversely, a silence probe on a
 * live connection that finds the same turn still running needs no history read:
 * the snapshot already restored its live items and the recovery check keeps its
 * own back-off for the HTTP fallback.
 */
export function threadNeedsReloadAfterSnapshot(input: LiveResyncInput): boolean {
  const running = Boolean(input.snapshotTurnId);
  const wasRunning = Boolean(input.previousTurnId) || input.threadShowsRunningTurn;
  if (!running && !input.pending && !wasRunning) return false;
  if (running && !input.reconnected && input.previousTurnId === input.snapshotTurnId) return false;
  return true;
}

export const LIVE_PROBE_SILENCE_MS = 8_000;

/**
 * Silence probe of the active-turn recovery check (it runs every 2 s): ask the
 * server for a live snapshot after 8 s without live events, at most every 8 s.
 * A hidden page cannot show the snapshot, so it no longer pulls one every 8 s
 * through a long silent tool run; it probes on the first check after it is
 * visible again.
 */
export function shouldProbeLiveState(input: { socketOpen: boolean; visible: boolean; silenceMs: number; sinceLastProbeMs: number }): boolean {
  return input.socketOpen && input.visible && input.silenceMs >= LIVE_PROBE_SILENCE_MS && input.sinceLastProbeMs >= LIVE_PROBE_SILENCE_MS;
}
