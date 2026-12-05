import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readThreadFromJsonl, readThreadSummaryFromJsonl, threadJsonlSessionsRoot } from "./threadFallback.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("forked JSONL recovery", () => {
  it("shows the submitted native Goal once, including when an indexed page starts after kickoff", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-goal-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-goal.jsonl");
    const t = (ms: number) => new Date(Date.UTC(2026, 10, 29, 4, 22, 0, ms)).toISOString();
    const event = (ms: number, type: string, rest: object) => ({ type: "event_msg", timestamp: t(ms), payload: { type, ...rest } });
    const update = event(10, "thread_goal_updated", { goal: { threadId: "goal", status: "active", objective: "核对额度并修复问题" } });
    const start = (id: string, ms: number) => event(ms, "task_started", { turn_id: id, turn_attribution: { turn_trigger: "goal" } });
    const hidden = { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\ninternal-only' }] } };
    const before = [{ type: "session_meta", payload: { id: "goal" } }, update, start("kickoff", 20)].map(record => JSON.stringify(record) + "\n").join("");
    const after = [hidden, event(40, "task_complete", { turn_id: "kickoff" }), start("auto", 50), hidden].map(record => JSON.stringify(record) + "\n").join("");
    await fs.writeFile(filePath, before + after);
    const full = await readThreadFromJsonl(filePath, "goal", root);
    const tail = await readThreadFromJsonl(filePath, "goal", root, { startOffset: Buffer.byteLength(before), syntheticTurnId: "kickoff" });
    for (const result of [full, tail]) {
      const items = (result.thread.turns as Array<{ items: Array<{ text?: string }> }>).flatMap(turn => turn.items);
      expect(items).toEqual([expect.objectContaining({ type: "userMessage", text: "核对额度并修复问题", id: "goal-input:kickoff" })]);
      expect(JSON.stringify(result)).not.toContain("internal-only");
    }
  });
  it("keeps assistant commentary out of the final answer channel", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-phase-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-phase.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "phase" } },
      { type: "turn_context", payload: { turn_id: "turn" } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "progress", phase: "commentary", content: [{ type: "output_text", text: "我先检查实现。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "answer", phase: "final_answer", content: [{ type: "output_text", text: "已经修好。" }] } }
    ];
    await fs.writeFile(filePath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
    const recovered = await readThreadFromJsonl(filePath, "phase", root);
    const items = (recovered.thread.turns as Array<{ items: Array<Record<string, unknown>> }>)[0].items;
    expect(items).toEqual([
      expect.objectContaining({ id: "progress", type: "reasoning", summary: ["我先检查实现。"], phase: "commentary" }),
      expect.objectContaining({ id: "answer", type: "agentMessage", text: "已经修好。", phase: "final_answer" })
    ]);
  });

  it("preserves unphased assistant replies before the final answer and hides labeled handoffs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-unphased-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-unphased.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "unphased" } },
      { type: "turn_context", payload: { turn_id: "turn" } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "first", phase: null, content: [{ type: "output_text", text: "已完成修改。\n\n# 交接摘要\n这是此段正文讨论的小标题。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "handoff", phase: "final_answer", content: [{ type: "output_text", text: "**交接摘要**\n\n这是内部交接内容。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "compact", content: [{ type: "output_text", text: "## 当前任务\n\n判断价格档。\n\n## 已读取证据\n\n已读配置。\n\n## 下一步\n\n核对。\n\n## 偏好与约束\n\n沿用原选择。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "body-heading", content: [{ type: "output_text", text: "## 当前任务\n\n回复正文。\n\n## 下一步\n\n完成提交。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "second", content: [{ type: "output_text", text: "正在检查实际页面。" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "answer", phase: "final_answer", content: [{ type: "output_text", text: "最终答复。" }] } }
    ];
    await fs.writeFile(filePath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
    const recovered = await readThreadFromJsonl(filePath, "unphased", root);
    const items = (recovered.thread.turns as Array<{ items: Array<Record<string, unknown>> }>)[0].items;
    expect(items).toEqual([
      expect.objectContaining({ id: "first", type: "agentMessage", text: "已完成修改。\n\n# 交接摘要\n这是此段正文讨论的小标题。" }),
      expect.objectContaining({ id: "handoff", type: "reasoning", summary: ["**交接摘要**\n\n这是内部交接内容。"], phase: "commentary" }),
      expect.objectContaining({ id: "compact", type: "reasoning", phase: "commentary" }),
      expect.objectContaining({ id: "body-heading", type: "agentMessage" }),
      expect.objectContaining({ id: "second", type: "agentMessage", text: "正在检查实际页面。" }),
      expect.objectContaining({ id: "answer", type: "agentMessage", text: "最终答复。", phase: "final_answer" })
    ]);
  });

  it("preserves call correlation, record time and output identity across byte-range pages", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-tools-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-tools.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "tools" } },
      { type: "turn_context", payload: { turn_id: "turn" } },
      { timestamp: "2026-09-16T01:00:00Z", type: "response_item", payload: { type: "custom_tool_call", id: "response-call", call_id: "call", name: "exec", description: "检查配置", input: "run()" } },
      { timestamp: "2026-09-16T01:00:01Z", type: "response_item", payload: { type: "custom_tool_call_output", id: "response-output", call_id: "call", output: "done" } }
    ];
    const lines = records.map((record) => JSON.stringify(record) + "\n");
    await fs.writeFile(filePath, lines.join(""));
    const full = await readThreadFromJsonl(filePath, "tools", root);
    const page = await readThreadFromJsonl(filePath, "tools", root, { startOffset: Buffer.byteLength(lines.slice(0, 3).join("")), syntheticTurnId: "turn" });
    const fullItems = (full.thread.turns as { items: Record<string, unknown>[] }[])[0].items;
    const pageItems = (page.thread.turns as { items: Record<string, unknown>[] }[])[0].items;
    expect(fullItems[0]).toMatchObject({ callId: "call", timelineAt: "2026-09-16T01:00:00Z", description: "检查配置", command: "run()" });
    expect(pageItems[0]).toEqual(fullItems[1]);
    expect(pageItems[0]).toMatchObject({ id: "response-output", callId: "call" });
  });
  it("resolves the owning history root for a disabled-account rollout", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-root-"));
    temporaryRoots.push(root);
    const sessionsRoot = path.join(root, "sessions");
    const filePath = path.join(sessionsRoot, "2026", "09", "rollout-thread.jsonl");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{}\n");

    expect(threadJsonlSessionsRoot(filePath, sessionsRoot)).toBe(sessionsRoot);
    expect(threadJsonlSessionsRoot(path.join(root, "outside.jsonl"), sessionsRoot)).toBeNull();
  });

  it("keeps the real user preview and hides continuation recovery across JSONL formats", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-continuation-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-thread.jsonl");
    const recovery = "<codex_internal_continuation_recovery>\nContinue immediately\n</codex_internal_continuation_recovery>";
    const records = [
      { type: "session_meta", payload: { id: "thread" } },
      { type: "turn_context", payload: { turn_id: "turn-1" } },
      { type: "response_item", payload: { type: "message", role: "user", id: "prompt", content: [{ type: "input_text", text: "真正的用户问题" }] } },
      { type: "turn_context", payload: { turn_id: "turn-2" } },
      { type: "event_msg", payload: { type: "user_message", message: recovery } },
      { type: "response_item", payload: { type: "message", role: "user", id: "internal", content: [{ type: "input_text", text: recovery }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", id: "answer", content: [{ type: "output_text", text: "最终答复" }] } }
    ];
    await fs.writeFile(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    const summary = await readThreadSummaryFromJsonl(filePath, "thread", root);
    expect(summary?.preview).toBe("真正的用户问题");
    const recovered = await readThreadFromJsonl(filePath, "thread", root);
    const items = (recovered.thread.turns as Array<{ items: Array<{ id: string }> }>).flatMap((turn) => turn.items);
    expect(items.map((item) => item.id)).toEqual(["prompt", "answer"]);
    expect(JSON.stringify(recovered)).not.toContain("codex_internal_continuation_recovery");
  });

  it("keeps the branch metadata and hides the injected AGENTS prelude", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-fallback-fork-"));
    temporaryRoots.push(root);
    const sessionsRoot = path.join(root, "sessions");
    const filePath = path.join(sessionsRoot, "2026", "09", "rollout-branch-thread.jsonl");
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const internalPrelude = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\ninternal\n</INSTRUCTIONS>\n<environment_context>\n<context/>\n</environment_context>";
    const records = [
      { timestamp: "2026-09-14T02:00:00Z", type: "session_meta", payload: { id: "branch-thread", session_id: "branch-thread", forked_from_id: "source-thread", timestamp: "2026-09-14T02:00:00Z" } },
      { timestamp: "2026-09-14T02:00:00Z", type: "session_meta", payload: { id: "source-thread", session_id: "source-thread", timestamp: "2026-09-01T02:00:00Z" } },
      { timestamp: "2026-09-14T02:00:01Z", type: "turn_context", payload: { turn_id: "turn-1" } },
      { timestamp: "2026-09-14T02:00:01Z", type: "response_item", payload: { type: "message", role: "user", id: "internal", content: [{ type: "input_text", text: internalPrelude }] } },
      { timestamp: "2026-09-14T02:00:02Z", type: "response_item", payload: { type: "message", role: "user", id: "prompt", content: [{ type: "input_text", text: "继续这个分支" }] } }
    ];
    await fs.writeFile(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);

    const summary = await readThreadSummaryFromJsonl(filePath, "branch-thread", sessionsRoot);
    expect(summary).toMatchObject({ id: "branch-thread", sessionId: "branch-thread", preview: "继续这个分支" });

    const recovered = await readThreadFromJsonl(filePath, "branch-thread", sessionsRoot);
    expect(recovered.thread).toMatchObject({ id: "branch-thread", sessionId: "branch-thread", preview: "继续这个分支" });
    expect((recovered.thread.turns as Array<{ items: Array<{ id: string }> }>).flatMap((turn) => turn.items).map((item) => item.id)).toEqual(["prompt"]);
  });
});

describe("thread summary cache", () => {
  it("serves an unchanged file from memory, hands out independent copies, and notices every change", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-summary-cache-"));
    temporaryRoots.push(root);
    const filePath = path.join(root, "rollout-cache.jsonl");
    const write = (extra = "") => fs.writeFile(filePath, [
      { type: "session_meta", payload: { id: "cached", timestamp: "2026-09-16T01:00:00Z", cwd: "/work" } },
      { type: "event_msg", payload: { type: "user_message", message: `第一条问题${extra}` } }
    ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    await write();
    // Whole-second timestamps survive a utimes round-trip exactly (nanosecond ones would not).
    await fs.utimes(filePath, 1_700_000_000, 1_700_000_000);
    const first = await readThreadSummaryFromJsonl(filePath, "cached", root);
    expect(first.preview).toBe("第一条问题");
    // Prove the second read never touches the file: overwrite it with same-length different
    // text and restore the old mtime. Same inode/size/mtime means "unchanged" to the cache.
    const before = await fs.stat(filePath);
    await write("").then(() => fs.readFile(filePath, "utf8")).then((text) => fs.writeFile(filePath, text.replace("第一条问题", "第二条问题")));
    await fs.utimes(filePath, 1_700_000_000, 1_700_000_000);
    expect((await fs.stat(filePath)).size).toBe(before.size);
    const second = await readThreadSummaryFromJsonl(filePath, "cached", root);
    expect(second.preview).toBe("第一条问题");
    expect(second).toEqual(first);
    // Mutating one caller's copy never leaks into the next caller.
    (second as Record<string, unknown>).name = "mutated"; (second.status as Record<string, unknown>).type = "mutated";
    const third = await readThreadSummaryFromJsonl(filePath, "cached", root);
    expect(third.name).toBe(first.name); expect((third.status as { type: string }).type).toBe("recoveredFromJsonl");
    // A rewrite (new size/mtime) is a miss, and the new content is read.
    await write("（已改）");
    expect((await readThreadSummaryFromJsonl(filePath, "cached", root)).preview).toBe("第一条问题（已改）");
  });
});

it("uses the native compaction record to identify a handoff with new headings", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thread-native-compaction-"));
  temporaryRoots.push(root);
  const filePath = path.join(root, "rollout-native-compaction.jsonl");
  const handoff = "## 当前任务\n\n任意新格式的交接稿。";
  const message = (id: string, text: string) => ({ type: "response_item", payload: {
    type: "message", role: "assistant", id, content: [{ type: "output_text", text }]
  } });
  const records = [
    { type: "session_meta", payload: { id: "compaction" } },
    { type: "turn_context", payload: { turn_id: "turn" } },
    message("before", "确认真实故障。"),
    message("handoff", handoff),
    { type: "token_usage_record", payload: {} },
    { type: "compacted", payload: { message: "Another language model started to solve this problem.\n\n" + handoff } },
    message("after", "## 当前任务\n\n这段实际正文仍然可见。")
  ];
  const lines = records.map(record => JSON.stringify(record) + "\n");
  await fs.writeFile(filePath, lines.join(""));
  const { thread } = await readThreadFromJsonl(filePath, "compaction", root);
  expect((thread.turns as { items: Record<string, unknown>[] }[])[0].items).toEqual([
    expect.objectContaining({ id: "before", type: "agentMessage" }),
    expect.objectContaining({ id: "handoff", type: "reasoning", summary: [handoff] }),
    expect.objectContaining({ id: "after", type: "agentMessage" })
  ]);
  const page = await readThreadFromJsonl(filePath, "compaction", root, {
    startOffset: Buffer.byteLength(lines.slice(0, 3).join("")),
    endOffset: Buffer.byteLength(lines.slice(0, 6).join("")),
    syntheticTurnId: "turn"
  });
  expect((page.thread.turns as { items: Record<string, unknown>[] }[])[0].items)
    .toEqual([expect.objectContaining({ id: "handoff", type: "reasoning" })]);
});
