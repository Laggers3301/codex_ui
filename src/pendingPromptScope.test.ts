import { describe, expect, it } from "vitest";
import { retainPendingPromptsOnProjectSwitch } from "./pendingPromptScope";

describe("retainPendingPromptsOnProjectSwitch", () => {
  it("keeps prompts that already belong to a conversation", () => {
    const entries = [
      { requestId: "thread-a", threadId: "thread-in-project-a" },
      { requestId: "thread-b", threadId: "thread-in-project-b" }
    ];
    expect(retainPendingPromptsOnProjectSwitch(entries, () => false)).toBe(entries);
  });

  it("keeps an in-flight new-thread prompt so its ack can attach it", () => {
    const entries = [{ requestId: "thread-new", threadId: null }];
    expect(retainPendingPromptsOnProjectSwitch(entries, (id) => id === "thread-new")).toEqual(entries);
  });

  it("drops settled draft prompts that can no longer be shown", () => {
    const kept = { requestId: "thread-a", threadId: "a" };
    const entries = [kept, { requestId: "thread-old-draft", threadId: null }];
    expect(retainPendingPromptsOnProjectSwitch(entries, () => false)).toEqual([kept]);
  });
});
