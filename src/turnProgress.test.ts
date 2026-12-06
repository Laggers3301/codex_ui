import { describe, expect, it } from "vitest";
import { readTurnProgress, turnProgressText, updateTurnProgress } from "./turnProgress";

describe("scoped turn progress", () => {
  it("keeps notices within their user/thread and rejects an old turn", () => {
    const old = { threadId: "a", turnId: "old", state: "no_progress", silentForMs: 130_000 };
    const current = updateTurnProgress({}, "gyj", old, "old");
    expect(current["gyj:a"]).toEqual(old);
    expect(current["other:a"]).toBeUndefined();
    expect(updateTurnProgress(current, "gyj", old, "new")).toBe(current);
    expect(updateTurnProgress(current, "gyj", { ...old, turnId: "new", state: "active" })).toBe(current);
    expect(updateTurnProgress(current, "gyj", { ...old, state: "active" })).toEqual({});
  });
  it("does not call an approval or collaboration wait a failed task", () => {
    expect(readTurnProgress({ threadId: "a" })).toBeNull();
    const progress = readTurnProgress({ threadId: "a", turnId: "t", state: "waiting_approval", silentForMs: 200_000 })!;
    expect(turnProgressText(progress)).toContain("等待操作批准");
    expect(turnProgressText({ ...progress, state: "waiting_user_input", silentForMs: 60 * 60_000 })).toBe("正在等待你回答问题，回答后会继续。");
    expect(turnProgressText({ ...progress, state: "waiting_subagents" })).toContain("子代理状态更新");
    expect(turnProgressText({ ...progress, state: "no_progress" })).toContain("核对运行状态");
  });
  it("reads the capacity fast-retry attempt and shows the server's text", () => {
    const message = "上游容量不足，正在快速重试（第 1/4 次）。号池会在当前会话接着执行。";
    const progress = readTurnProgress({ threadId: "a", turnId: "t", state: "upstream_retry", silentForMs: 4_000, message, fastRetry: { attempt: 1, maxAttempts: 4 } })!;
    expect(progress.fastRetry).toEqual({ attempt: 1, maxAttempts: 4 });
    expect(turnProgressText(progress)).toBe(message);
    expect(turnProgressText(progress)).not.toContain("分钟后");
    for (const fastRetry of [null, "1/4", { attempt: 0, maxAttempts: 4 }, { attempt: 5, maxAttempts: 4 }, { attempt: 1.5, maxAttempts: 4 }]) {
      expect(readTurnProgress({ threadId: "a", turnId: "t", state: "upstream_retry", fastRetry })).not.toHaveProperty("fastRetry");
    }
  });
});
