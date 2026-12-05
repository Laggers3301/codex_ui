import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "./appErrors.js";
import type { ProjectStore } from "./db.js";
import { DiagnosticsRecorder } from "./diagnosticsRecorder.js";
import { classifyUpstreamFailure, reportAutoInterrupt, reportTurnFailure, resetTurnFailureAlertsForTest } from "./turnFailureAlerts.js";
import { sendUserPush } from "./webPush.js";
vi.mock("./webPush.js", () => ({ sendUserPush: vi.fn().mockResolvedValue({ subscriptions: 1, accepted: 1, failed: 0 }), pushPublicKey: vi.fn() }));

const store = { getThreadOwner: (threadId: string) => ({ projectId: `project-of-${threadId}` }) } as unknown as ProjectStore;
const detail = { userId: "gyj", accountId: "260831", threadId: "thread-a", turnId: "turn-a", silentForMs: 21 * 60_000, phase: "running", upstreamRetry: "sampling 2/5" };
const capacity = { message: "Selected model is at capacity. Please try a different model." };

beforeEach(() => { resetTurnFailureAlertsForTest(); vi.mocked(sendUserPush).mockClear(); });

describe("failure push", () => {
  it("classifies only upstream failures", () => {
    expect(classifyUpstreamFailure(capacity)).toMatchObject({ code: "model_overloaded", title: "上游容量不足，本轮失败" });
    expect(classifyUpstreamFailure({ message: "stream disconnected before completion: peer closed connection" })).toMatchObject({ code: "stream_disconnected" });
    expect(classifyUpstreamFailure({ message: "Too Many Requests", status: 429 })).toMatchObject({ title: "上游限流，本轮失败" });
    expect(classifyUpstreamFailure(new AppError("upstream_capacity", "x"))).toMatchObject({ title: "上游容量不足，本轮失败" });
    expect(classifyUpstreamFailure(new AppError("user_stopped", "x"))).toBeNull();
    expect(classifyUpstreamFailure(new AppError("memory_pressure", "x"))).toBeNull();
    expect(classifyUpstreamFailure({ message: "prompt is too long" })).toBeNull();
    expect(classifyUpstreamFailure(undefined)).toBeNull();
  });

  it("pushes one notification naming the cause when the watchdog interrupts a turn", () => {
    const recorder = new DiagnosticsRecorder();
    reportAutoInterrupt(store, detail, new AppError("upstream_capacity", "long message"), { recorder });
    expect(sendUserPush).toHaveBeenCalledTimes(1);
    const [, owner, payload] = vi.mocked(sendUserPush).mock.calls[0];
    expect(owner).toBe("gyj");
    expect(payload).toMatchObject({ type: "failed", threadId: "thread-a", projectId: "project-of-thread-a", title: "上游容量不足，已自动中断" });
    expect(payload.body).toContain("21 分钟");
    expect(recorder.recentAutoInterrupts()[0]).toMatchObject({ code: "upstream_capacity", turnId: "turn-a" });

    // The interrupted turn later completes with the same stop error: no second notification.
    reportTurnFailure(store, detail, new AppError("upstream_capacity", "x"), false, { recorder });
    expect(sendUserPush).toHaveBeenCalledTimes(1);
    expect(recorder.recentTurnFailures()).toEqual([]);

    reportAutoInterrupt(store, { ...detail, turnId: "turn-b" }, new AppError("stalled_turn", "x"), { recorder });
    reportAutoInterrupt(store, { ...detail, turnId: "turn-c" }, new AppError("compact_failed", "x"), { recorder });
    expect(vi.mocked(sendUserPush).mock.calls.map(call => call[2].title)).toEqual(["上游容量不足，已自动中断", "长时间无进展，已自动中断", "上下文压缩失败，已自动中断"]);
  });

  it("waits for scheduled retries and notifies only the final upstream failure, once", () => {
    const recorder = new DiagnosticsRecorder();
    const turn = { userId: "wxr", accountId: "260707", threadId: "thread-f", turnId: "turn-1" };
    reportTurnFailure(store, turn, capacity, true, { recorder }); // automatic retry still scheduled
    expect(sendUserPush).not.toHaveBeenCalled();
    reportTurnFailure(store, { ...turn, turnId: "turn-2" }, capacity, false, { recorder }); // retries exhausted
    reportTurnFailure(store, { ...turn, turnId: "turn-2" }, capacity, false, { recorder });
    expect(sendUserPush).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendUserPush).mock.calls[0][1]).toBe("wxr");
    expect(vi.mocked(sendUserPush).mock.calls[0][2]).toMatchObject({ type: "failed", threadId: "thread-f", title: "上游容量不足，本轮失败" });
    expect(recorder.recentTurnFailures()).toEqual([expect.objectContaining({ turnId: "turn-2", code: "model_overloaded", userId: "wxr", accountId: "260707" })]);

    reportTurnFailure(store, { ...turn, turnId: "turn-3" }, new AppError("user_stopped", "x"), false, { recorder });
    reportTurnFailure(store, { ...turn, turnId: "turn-4" }, { message: "prompt is too long" }, false, { recorder });
    expect(sendUserPush).toHaveBeenCalledTimes(1);
  });

  it("never throws into the caller when push delivery fails", async () => {
    vi.mocked(sendUserPush).mockRejectedValueOnce(new Error("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => reportTurnFailure(store, { userId: "u", accountId: null, threadId: "t", turnId: "x" }, capacity, false)).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledWith("Failure push failed", expect.any(Error));
    const broken = { getThreadOwner: () => { throw new Error("db closed"); } } as unknown as ProjectStore;
    expect(() => reportAutoInterrupt(broken, { ...detail, turnId: "y" }, new AppError("stalled_turn", "x"))).not.toThrow();
    warn.mockRestore();
  });
});
