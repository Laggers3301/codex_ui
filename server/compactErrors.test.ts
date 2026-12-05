import { describe, expect, it } from "vitest";
import { compactFailureMessage, parseCompactFailures } from "./compactErrors.js";

describe("parseCompactFailures", () => {
  it("extracts turn id and upstream reason from a prefixed ANSI WARN line", () => {
    const line = "[260707] \x1b[2m2026-12-04T10:20:26.789805Z\x1b[0m \x1b[33m WARN\x1b[0m session_loop{thread_id=t}: codex_core::responses_retry: remote compaction v2 stream failed; retrying request after delay turn_id=01a24091-8814 retries=1 max_retries=2 compact_error=Selected model is at capacity. Please try a different model.";
    expect(parseCompactFailures(`noise\n${line}\n`)).toEqual([{ turnId: "01a24091-8814", reason: "Selected model is at capacity. Please try a different model.", retries: 1, maxRetries: 2, final: false }]);
  });
  it("marks the last retry as final", () => {
    const line = "WARN codex_core::responses_retry: remote compaction v2 stream failed; retrying request after delay turn_id=t1 retries=2 max_retries=2 compact_error=boom";
    expect(parseCompactFailures(line)[0]).toMatchObject({ turnId: "t1", final: true, reason: "boom" });
  });
  it("ignores unrelated stderr", () => {
    expect(parseCompactFailures("WARN codex_core: something else turn_id=x")).toEqual([]);
  });
  it("explains capacity errors as upstream busy", () => {
    expect(compactFailureMessage("Selected model is at capacity.")).toContain("服务端繁忙");
  });
});
