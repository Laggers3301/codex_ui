const internalPrefixes = [
  "<codex_internal_context_recovery>",
  "<codex_internal_continuation_recovery>",
  "<codex_internal_retry>",
  "Another language model started to solve this problem"
];
const handoffHeading = /^(?:#{1,6}[ \t]*)?(?:\*{1,3}[ \t]*)?交接摘要(?:[ \t]*\*{1,3})?[ \t]*(?:[：:]|\r?\n|$)/;
const taskHeading = /^#{1,6}[ \t]+当前任务[ \t]*\r?\n/;
const handoffSections = /^#{1,6}[ \t]+(?:偏好与约束|约束与偏好|验证与约束|上次编辑状态|上轮已做修改|建议回答结构)[ \t]*\r?$/m;

// Older Ark runtimes persist these compaction summaries as unphased assistant
// messages. Require the full section combination, never the opening title alone.
const arkHandoffLayouts = [
  ["已完成核实", "下一步实现", "约束"],
  ["已确认", "当前代码状态", "下一步", "注意"],
  ["已定位根因", "当前目录状态", "下一步", "注意事项"],
  ["已完成", "验证结果", "发布步骤", "约束"]
];

export function isInternalAgentMessageText(value: unknown, phase?: unknown): boolean {
  const text = typeof value === "string" ? value.trimStart() : "";
  if (internalPrefixes.some(prefix => text.startsWith(prefix)) || handoffHeading.test(text)) return true;
  if (!taskHeading.test(text)) return false;
  if (handoffSections.test(text)) return true;
  if (phase === "final_answer") return false;
  const headings = new Set(Array.from(text.matchAll(/^#{1,6}[ \t]+([^\r\n]+)\r?$/gm), match => match[1].trim()));
  return arkHandoffLayouts.some(layout => layout.every(heading => headings.has(heading)));
}

export function couldBeInternalAgentMessage(text: string): boolean {
  const start = text.trimStart();
  const heading = start.replace(/^(?:#{1,6}[ \t]*)?(?:\*{1,3}[ \t]*)?/, "");
  if (internalPrefixes.some(prefix => prefix.startsWith(start)) || "交接摘要".startsWith(heading)) {
    return true;
  }
  // Wait for the next sections only if the message opened with the task heading.
  return taskHeading.test(start) || (/^#{1,6}[ \t]*/.test(start) && "当前任务".startsWith(heading.trimEnd()));
}
