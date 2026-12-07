import { describe, expect, it } from "vitest";
import {
  CAPACITY_EVIDENCE_WINDOW_MS, CapacityEvidence, EVIDENCE_CANDIDATE_MIN_SAMPLES, EVIDENCE_MIN_FAILURE_RATE_GAP,
  EVIDENCE_SOURCE_MIN_FAILURE_RATE, EVIDENCE_SOURCE_MIN_SAMPLES
} from "./capacityEvidence.js";

const MODEL = "gpt-6.1-sol";
const record = (evidence: CapacityEvidence, accountId: string, failures: number, successes: number, model = MODEL) => {
  for (let index = 0; index < failures; index += 1) evidence.failure(accountId, model);
  for (let index = 0; index < successes; index += 1) evidence.success(accountId, model);
};

describe("capacity account evidence", () => {
  it("uses the approved thresholds", () => {
    expect([CAPACITY_EVIDENCE_WINDOW_MS, EVIDENCE_SOURCE_MIN_FAILURE_RATE, EVIDENCE_SOURCE_MIN_SAMPLES, EVIDENCE_CANDIDATE_MIN_SAMPLES, EVIDENCE_MIN_FAILURE_RATE_GAP])
      .toEqual([15 * 60_000, 0.5, 6, 4, 0.25]);
  });

  it("blames the account only from 6 attempts with at least half at capacity", () => {
    const evidence = new CapacityEvidence();
    record(evidence, "a", 3, 2);
    expect(evidence.sourceIsFailing("a", MODEL)).toBe(false); // 5 samples
    evidence.success("a", MODEL);
    expect(evidence.stats("a", MODEL)).toEqual({ samples: 6, failures: 3, failureRate: 0.5 });
    expect(evidence.sourceIsFailing("a", MODEL)).toBe(true);
    evidence.success("a", MODEL);
    expect(evidence.sourceIsFailing("a", MODEL)).toBe(false); // 3 of 7
  });

  it("keeps models and accounts apart", () => {
    const evidence = new CapacityEvidence();
    record(evidence, "a", 6, 0);
    expect(evidence.sourceIsFailing("a", "gpt-6-astra")).toBe(false);
    expect(evidence.stats("b", MODEL).samples).toBe(0);
  });

  it("names a candidate only with 4+ attempts and a failure rate at least 25 points lower, best first", () => {
    const evidence = new CapacityEvidence();
    record(evidence, "a", 6, 2); // 75%
    record(evidence, "b", 1, 2); // 3 samples: too few
    record(evidence, "c", 2, 2); // 50%: exactly 25 points lower
    record(evidence, "d", 1, 4); // 20%
    record(evidence, "e", 3, 1); // 75%: no better
    expect(evidence.betterCandidate("a", MODEL, ["b", "c", "d", "e"])).toMatchObject({ accountId: "d", target: { samples: 5, failureRate: 0.2 }, source: { failureRate: 0.75 } });
    expect(evidence.betterCandidate("a", MODEL, ["b", "c", "e"])?.accountId).toBe("c");
    expect(evidence.betterCandidate("a", MODEL, ["b", "e"])).toBeNull();
    expect(evidence.betterCandidate("a", MODEL, [])).toBeNull();
  });

  it("forgets attempts older than 15 minutes", () => {
    let now = 1_000_000;
    const evidence = new CapacityEvidence(() => now);
    record(evidence, "a", 6, 0);
    now += CAPACITY_EVIDENCE_WINDOW_MS - 1;
    expect(evidence.stats("a", MODEL).samples).toBe(6);
    now += 2;
    expect(evidence.stats("a", MODEL)).toEqual({ samples: 0, failures: 0, failureRate: null });
  });
});
