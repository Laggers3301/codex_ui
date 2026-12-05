// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});
import { imagePreviewsFromItem, imageTargetsFromText } from "./App";
import { coalesceToolOutputs, collapseCodeModeWrappers } from "./conversationTimeline";

it("gives a path written in the reply one preview and retains structured-only images", () => {
  const repeated = "/tmp/codex_remote_uploads/test/session/answer.png";
  const extra = "/tmp/codex_remote_uploads/test/session/extra.png";
  const text = repeated + "\n\n![](" + repeated + ")";
  const item = { id: "agent", type: "agentMessage", text, attachments: [repeated, extra] };
  expect(imagePreviewsFromItem(item, "project", undefined, repeated).map(image => image.target)).toEqual([extra]);
  expect(imagePreviewsFromItem(item, "project", undefined, text).map(image => image.target)).toEqual([extra]);
  expect(imagePreviewsFromItem({ id: "tool", type: "toolCall", output: repeated }, "project").map(image => image.target))
    .toEqual([repeated]);
});

it("counts a file URL and its absolute path only once", () => {
  const target = "/tmp/codex_remote_uploads/test/session/answer.png";
  expect(imageTargetsFromText(target + "\nfile://" + target)).toEqual([target]);
  expect(imageTargetsFromText("file://" + target + "\n\n![](" + target + ")")).toEqual([]);
});

it("uses the preserved history image when an old upload path is unavailable", () => {
  const item = {
    id: "tool",
    type: "toolCall",
    tool: "view_image",
    input: { path: "/tmp/codex_remote_uploads/gxc/old/image.png" },
    aggregatedOutput: "Output:\n__codex_history_image__:1322916:1387335:jpeg"
  };
  expect(imagePreviewsFromItem(item, "project", undefined, undefined, "thread").map(image => image.src))
    .toEqual(["/api/threads/thread/history-image?start=1322916&end=1387335"]);
});

it("keeps history images attached to concrete view_image calls when an exec wrapper collapses", () => {
  const items = collapseCodeModeWrappers(coalesceToolOutputs([
    { id: "wrapper", callId: "wrapper", type: "toolCall", tool: "exec", command: "await tools.view_image(...)", timelineAt: "2026-10-22T12:15:40.000Z" },
    { id: "first", sourceItemId: "exec-first", callId: "first", type: "toolCall", tool: "view_image", input: { path: "/tmp/uploads/gxc/old/first.png" }, timelineAt: "2026-10-22T12:15:41.000Z" },
    { id: "second", sourceItemId: "exec-second", callId: "second", type: "toolCall", tool: "view_image", input: { path: "/tmp/uploads/gxc/old/second.png" }, timelineAt: "2026-10-22T12:15:42.000Z" },
    { id: "output", callId: "wrapper", type: "toolCallOutput", aggregatedOutput: "__codex_history_image__:10:20:png\n__codex_history_image__:30:40:jpeg", timelineAt: "2026-10-22T12:15:43.000Z" }
  ]));
  expect(items.map(item => item.id)).toEqual(["first", "second"]);
  expect(items.flatMap(item => imagePreviewsFromItem(item, "project", undefined, undefined, "thread").map(image => image.src)))
    .toEqual([
      "/api/threads/thread/history-image?start=10&end=20",
      "/api/threads/thread/history-image?start=30&end=40"
    ]);
});
