import { describe, expect, it } from "vitest";
import { shouldProbeLiveState, threadNeedsReloadAfterSnapshot } from "./liveResync";

const base = { previousTurnId: undefined, snapshotTurnId: undefined, pending: false, threadShowsRunningTurn: false, reconnected: false };

describe("live snapshot resync", () => {
  it("re-reads a conversation whose turn finished while the phone app was in the background", () => {
    // The page saw turn/started (and streamed part of the answer) but missed turn/completed.
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "turn", reconnected: true })).toBe(true);
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "turn" })).toBe(true);
  });

  it("does not re-read history when a silence probe finds the same turn still running", () => {
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "turn", snapshotTurnId: "turn" })).toBe(false);
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "turn", snapshotTurnId: "turn", threadShowsRunningTurn: true })).toBe(false);
  });

  it("re-reads after a reconnect even if the same turn is still running, since events may be missing", () => {
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "turn", snapshotTurnId: "turn", reconnected: true })).toBe(true);
  });

  it("re-reads when a different or unknown turn is running", () => {
    expect(threadNeedsReloadAfterSnapshot({ ...base, previousTurnId: "old", snapshotTurnId: "new" })).toBe(true);
    expect(threadNeedsReloadAfterSnapshot({ ...base, snapshotTurnId: "new" })).toBe(true);
  });

  it("keeps the previous triggers: a pending prompt or history that still shows a running turn", () => {
    expect(threadNeedsReloadAfterSnapshot({ ...base, pending: true })).toBe(true);
    expect(threadNeedsReloadAfterSnapshot({ ...base, threadShowsRunningTurn: true })).toBe(true);
  });

  it("leaves an idle conversation alone", () => {
    expect(threadNeedsReloadAfterSnapshot(base)).toBe(false);
    expect(threadNeedsReloadAfterSnapshot({ ...base, reconnected: true })).toBe(false);
  });
});

describe("live state silence probe", () => {
  const visible = { socketOpen: true, visible: true, silenceMs: 8_000, sinceLastProbeMs: 8_000 };
  it("probes a visible page after 8 s of silence, at most every 8 s", () => {
    expect(shouldProbeLiveState(visible)).toBe(true);
    expect(shouldProbeLiveState({ ...visible, silenceMs: 7_999 })).toBe(false);
    expect(shouldProbeLiveState({ ...visible, sinceLastProbeMs: 7_999 })).toBe(false);
    expect(shouldProbeLiveState({ ...visible, socketOpen: false })).toBe(false);
  });
  it("does not pull snapshots for a hidden page", () => {
    expect(shouldProbeLiveState({ ...visible, visible: false, silenceMs: 600_000, sinceLastProbeMs: 600_000 })).toBe(false);
  });
});
