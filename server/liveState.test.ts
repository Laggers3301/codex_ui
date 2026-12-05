import { describe, expect, it } from "vitest";
import { LiveStateStore } from "./liveState.js";

describe("LiveStateStore reconnect bounds", () => {
  it("streams commentary as reasoning without creating an agent message", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "thread", turnId: "turn" } });
    const started = state.recordNotification({ method: "item/started", params: { threadId: "thread", turnId: "turn", item: { id: "progress", type: "agentMessage", phase: "commentary", text: "" } } });
    expect(started).toMatchObject({ kind: "reasoning", item: { itemId: "progress", text: "", completed: false } });
    const delta = state.recordNotification({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "progress", delta: "正在检查" } });
    expect(delta).toMatchObject({ kind: "reasoning", item: { text: "正在检查" } });
    const completed = state.recordNotification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: "progress", type: "agentMessage", phase: "commentary", text: "正在检查实现" } } });
    expect(completed).toMatchObject({ kind: "reasoning", item: { text: "正在检查实现", completed: true } });
    expect(state.snapshot().agentMessages).toEqual([]);
    expect(state.snapshot().reasoningMessages).toEqual([
      expect.objectContaining({ itemId: "progress", text: "正在检查实现", completed: true })
    ]);

    state.recordNotification({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "answer", delta: "最终结果" } });
    expect(state.snapshot().agentMessages).toEqual([
      expect.objectContaining({ itemId: "answer", text: "最终结果" })
    ]);
  });

  it("preserves explicit tool descriptions across updates", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "t", turnId: "u" } });
    state.recordNotification({ method: "item/started", params: { threadId: "t", turnId: "u", item: { id: "i", type: "commandExecution", command: "pwd", description: "检查目录" } } });
    state.recordNotification({ method: "item/completed", params: { threadId: "t", turnId: "u", item: { id: "i", type: "commandExecution", command: "pwd" } } });
    expect(state.snapshot().toolItems[0]).toMatchObject({ description: "检查目录", input: "pwd", completed: true });
  });
  it("promotes an agent item to final answer when completion supplies the phase", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "thread", turnId: "turn" } });
    state.recordNotification({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "answer", delta: "正文" } });
    expect(state.snapshot().agentMessages[0].phase).toBeUndefined();
    state.recordNotification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "正文" } } });
    expect(state.snapshot().agentMessages[0]).toMatchObject({ phase: "final_answer", completed: true });
  });
  it("keeps labeled handoff messages internal even if upstream marks them final", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "thread", turnId: "turn" } });
    const completed = state.recordNotification({
      method: "item/completed",
      params: {
        threadId: "thread",
        turnId: "turn",
        item: { id: "handoff", type: "agentMessage", phase: "final_answer", text: "**交接摘要**\n最新目标" }
      }
    });
    expect(completed?.kind).toBe("reasoning");
    expect(state.snapshot().agentMessages).toEqual([]);
  });
  it("preserves typed async agent questions as tools for reconnect and answer delivery", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "thread", turnId: "turn" } });
    const item = { type: "agentMessage", id: "question", delivery: "async", text: "请选择", questions: [{ title: "请选择", options: ["A", "B"] }] };
    const update = state.recordNotification({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } });
    expect(update?.kind).toBe("tool");
    expect(state.snapshot().agentMessages).toEqual([]);
    expect(state.snapshot().toolItems[0]).toMatchObject({ itemId: "question", tool: "request_user_input_async" });
    expect(JSON.parse(state.snapshot().toolItems[0].input)).toEqual({ questions: item.questions });
    expect(state.recordNotification({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "question", delta: "请选择" } })).toBeNull();
    state.recordNotification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item } });
    expect(state.snapshot().agentMessages).toEqual([]);
    expect(state.snapshot().toolItems[0].completed).toBe(true);
  });

  it("does not split or reorder a message when a tool completes between deltas", () => {
    const state = new LiveStateStore();
    state.recordNotification({ method: "turn/started", params: { threadId: "thread", turnId: "turn" } });
    const delta = (text: string) => state.recordNotification({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", itemId: "message", delta: text } });
    const first = delta("before ");
    state.recordNotification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: "tool", type: "imageView" } } });
    const last = delta("after");
    expect(last?.item.itemId).toBe(first?.item.itemId);
    expect(last?.item.sequence).toBe(first?.item.sequence);
    expect(state.snapshot().agentMessages).toHaveLength(1);
    expect(state.snapshot().agentMessages[0].text).toBe("before after");
  });
  it("bounds live replay while preserving the newest active-turn previews", () => {
    const state = new LiveStateStore();
    const threadId = "thread-long";
    const turnId = "turn-long";

    state.recordNotification({
      method: "turn/started",
      params: { thread: { id: threadId }, turn: { id: turnId } }
    });

    for (let index = 0; index < 70; index += 1) {
      state.recordNotification({
        method: "item/commandExecution/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: `tool-${index}`,
            type: "commandExecution",
            command: `command-${index}-${"x".repeat(10_000)}`,
            output: `output-${index}-${"y".repeat(10_000)}`
          }
        }
      });
    }

    for (let index = 0; index < 45; index += 1) {
      state.recordNotification({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId,
          itemId: `message-${index}`,
          delta: `message-${index}`
        }
      });
    }

    const snapshot = state.snapshot();
    expect(snapshot.activeTurns).toHaveLength(1);
    expect(snapshot.toolItems).toHaveLength(48);
    expect(snapshot.agentMessages).toHaveLength(32);
    expect(snapshot.toolItems.at(-1)?.itemId).toBe("tool-69");
    expect(snapshot.agentMessages.at(-1)?.sourceItemId).toBe("message-44");
    expect(snapshot.toolItems.every((item) => item.input.length <= 6_000 && item.output.length <= 6_000)).toBe(true);
    expect(JSON.stringify(snapshot).length).toBeLessThan(650_000);

    state.recordNotification({
      method: "turn/completed",
      params: { thread: { id: threadId }, turn: { id: turnId } }
    });
    expect(state.snapshot()).toMatchObject({ agentMessages: [], toolItems: [], activeTurns: [] });

    state.recordNotification({
      method: "item/commandExecution/completed",
      params: {
        threadId,
        turnId,
        item: { id: "late-tool", type: "commandExecution", command: "late", output: "late" }
      }
    });
    expect(state.snapshot()).toMatchObject({ agentMessages: [], toolItems: [], activeTurns: [] });
  });
});
