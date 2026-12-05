import {expect,it} from 'vitest';
import {agentMessageDisplay,applyLiveAgentUpdate,keepSnapshotAgent} from './liveAgentUpdates';
const metadata={threadId:'thread',turnId:'turn',startedAt:'start',sequence:1,sourceItemId:'item'};
it('retains completed commentary from an active turn when a tool or reconnect snapshot arrives',()=>{
 const paragraph={...metadata,text:'工具前的解释',completed:true,streamState:'completed' as const};
 expect(keepSnapshotAgent(paragraph,{thread:'turn'})).toBe(true);
 expect(keepSnapshotAgent(paragraph,{thread:'new-turn'})).toBe(false);
 expect(keepSnapshotAgent({...paragraph,streamState:'superseded'},{thread:'turn'})).toBe(false);
});
it('reuses identical wire snapshots so repeated updates do not trigger transcript rendering',()=>{
 const first=applyLiveAgentUpdate(undefined,{...metadata,text:'unchanged'})!;
 expect(applyLiveAgentUpdate(first,{...metadata,text:'unchanged'})).toBe(first);
 expect(applyLiveAgentUpdate(first,{...metadata,text:'changed'})?.text).toBe('changed');
});
it('accepts old-server snapshots and preserves full Markdown boundaries',()=>{
 expect(applyLiveAgentUpdate(undefined,{...metadata,text:'正文\n\n**中文 code**'})).toEqual({...metadata,text:'正文\n\n**中文 code**'});
});
it('appends compact updates exactly once, including whitespace and Unicode',()=>{
 const first=applyLiveAgentUpdate(undefined,{...metadata,delta:'中🙂',textOffset:0})!;
 const final=applyLiveAgentUpdate(first,{...metadata,delta:'\n\n1. item',textOffset:first.text.length})!;
 expect(final.text).toBe('中🙂\n\n1. item');
 expect(applyLiveAgentUpdate(final,{...metadata,delta:'\n\n1. item',textOffset:first.text.length})).toBeNull();
});
it('detects missing bases and accepts an authoritative reconnect snapshot',()=>{
 expect(applyLiveAgentUpdate(undefined,{...metadata,delta:'tail',textOffset:8})).toBeNull();
 const recovered=applyLiveAgentUpdate(undefined,{...metadata,text:'previous'})!;
 expect(applyLiveAgentUpdate(recovered,{...metadata,delta:' tail',textOffset:8})?.text).toBe('previous tail');
});

it("keeps ordinary Ark output visible without a phase and groups only marked activity", () => {
  expect(agentMessageDisplay(undefined, "已修复图片预览。", true)).toBe("body");
  expect(agentMessageDisplay(undefined, "已修复图片预览。")).toBe("body");
  expect(agentMessageDisplay(undefined, "正文\n## 交接摘要\n这里是讨论标题")).toBe("body");
  expect(agentMessageDisplay("commentary", "开始检查")).toBe("activity");
  for (const partial of ["#", "**交接", "<codex_internal_", "Another language model"]) {
    expect(agentMessageDisplay(undefined, partial, true)).toBe("pending");
  }
  expect(agentMessageDisplay("final_answer", "**交接摘要**\n内部内容")).toBe("activity");
  expect(agentMessageDisplay(undefined, "<codex_internal_context_recovery>\n内部内容")).toBe("activity");
});

it("keeps a streamed compaction handoff out of ordinary replies from its first heading", () => {
  const handoff = "## 当前任务\n\n判断价格档。\n\n## 已读取证据\n\n已读配置。";
  for (const prefix of ["##", "## 当", "## 当前任务", handoff, handoff + "\n\n## 偏好与约"]) {
    expect(agentMessageDisplay(undefined, prefix, true)).toBe("pending");
  }
  const internal = handoff + "\n\n## 下一步\n\n核对。\n\n## 偏好与约束\n\n沿用原选择。";
  expect(agentMessageDisplay(undefined, internal, true)).toBe("activity");
  expect(agentMessageDisplay("final_answer", internal)).toBe("activity");
  expect(agentMessageDisplay(undefined, handoff)).toBe("body");
  expect(agentMessageDisplay(undefined, "## 当前任务清单\n\n正常回复。", true)).toBe("body");
  expect(agentMessageDisplay(undefined, "正常回复\n\n## 当前任务\n\n## 偏好与约束")).toBe("body");
});

it("recognizes the Ark handoff format that arrives unphased after a compaction", () => {
  const text = "## 当前任务\n修复渲染。\n\n## 已完成核实\n已核对。\n\n## 下一步实现\n继续修改。\n\n## 约束\n保留现有会话。";
  expect(agentMessageDisplay(undefined, text.slice(0, text.indexOf("## 约束")), true)).toBe("pending");
  expect(agentMessageDisplay(undefined, text, true)).toBe("activity");
  expect(agentMessageDisplay(undefined, text)).toBe("activity");
  expect(agentMessageDisplay("final_answer", text)).toBe("body");
  expect(agentMessageDisplay(undefined, "## 当前任务\n\n普通回复。\n\n## 已完成\n结束。\n\n## 约束\n无。")).toBe("body");
});
