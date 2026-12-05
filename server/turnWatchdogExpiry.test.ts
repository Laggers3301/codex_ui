import { describe, expect, it } from "vitest";
import { TurnWatchdog } from "./turnWatchdog.js";

describe("TurnWatchdog probe expiry", () => {
  it("re-claims a turn whose probe never settled after 60s and releases its slot", () => {
    const w = new TurnWatchdog();
    w.start("u", "acc", "t", "turn-1", 0);
    const first = w.claimDueProbes(130_000);
    expect(first).toHaveLength(1);
    // The probe never resolves or fails (wedged runtime).
    expect(w.claimDueProbes(170_000)).toHaveLength(0);
    const again = w.claimDueProbes(191_000);
    expect(again).toHaveLength(1);
    expect(again[0].token).not.toBe(first[0].token);
    expect(w.all().map(t => t.turnId)).toEqual(["turn-1"]);
  });
});
