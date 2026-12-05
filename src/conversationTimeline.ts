import { agentMessageDisplay } from "./liveAgentUpdates";
import type { ThreadItem } from "./types";
import { parseQuestionToolItem } from "./questionTool";

export function isAsyncUserNotice(item: Partial<Pick<ThreadItem, "tool" | "toolName" | "name">>): boolean {
  return [item.tool, item.toolName, item.name].some(name =>
    typeof name === "string" && /(?:^|\.)send_message_to_user_async$/.test(name.trim()));
}

/** These are progress messages, not questions or tool output for the user. */
export function asyncUserNoticeText(item: Partial<Pick<ThreadItem, "input" | "arguments" | "command">>): string {
  for (let value of [item.input, item.arguments, item.command]) {
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch { continue; }
    }
    if (value && typeof value === "object" && "message" in value && typeof value.message === "string") {
      return value.message.trim();
    }
  }
  return "";
}

export function correlationId(item: ThreadItem): string {
  return String(item.callId ?? item.call_id ?? item.toolCallId ?? item.tool_call_id ?? "");
}

export function timelineTime(item: ThreadItem): number {
  const value = Date.parse(String(item.timelineAt ?? item.startedAt ?? ""));
  return Number.isFinite(value) ? value : 0;
}

export function latestUserTimelineIndex(items: ThreadItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const type = String(item.type ?? "").toLowerCase();
    const role = String(item.role ?? "").toLowerCase();
    if (type === "usermessage" || type === "user" || role === "user") return index;
  }
  return -1;
}

export interface SteerTimelineBoundary {
  id: string;
  text: string;
  submittedText?: string;
  timelineAt: string;
  beforeItemIds: string[];
}

/** A steer belongs to the running turn, not a detached conversation tail.
 * Previously visible items retain their positions even if their output finishes
 * later. New live identities go after the steer, without trusting clock skew. */
export function mergeSteerTimelineItems(items: ThreadItem[], boundaries: SteerTimelineBoundary[], matches = (item: ThreadItem, boundary: SteerTimelineBoundary) => String(item.text ?? "").trim() === (boundary.submittedText ?? boundary.text).trim()): ThreadItem[] {
  let result = items;
  for (const boundary of boundaries) {
    const old = new Set(boundary.beforeItemIds);
    const known = (item: ThreadItem) => old.has(item.id) || old.has(String(item.sourceItemId ?? "")) || Boolean(correlationId(item) && old.has(correlationId(item)));
    const native = result.find(item => !known(item) && ["usermessage", "user"].includes(item.type.toLowerCase()) && matches(item, boundary));
    const user = native ?? {id:boundary.id,type:"userMessage",role:"user",text:boundary.text,timelineAt:boundary.timelineAt};
    const before: ThreadItem[] = [], after: ThreadItem[] = [];
    for (const item of result) {
      if (item === native || item.id === boundary.id) continue;
      const follows = !known(item) && (item.timelineLive === true || timelineTime(item) > Date.parse(boundary.timelineAt));
      (follows ? after : before).push(item);
    }
    result = [...before, user, ...after];
  }
  return result;
}

/** One invocation owns its output, even if parallel calls finish out of order. */
export function coalesceToolOutputs(items: ThreadItem[], preserveRetired = false): ThreadItem[] {
  const calls = new Map<string, ThreadItem>();
  const copies = items.filter(item => preserveRetired || item.streamState !== "superseded").map((item) => {
    const copy = { ...item };
    const type = item.type.toLowerCase().replace(/_/g, "");
    const question = ["functioncall", "customtoolcall", "dynamictoolcall", "agentmessage"].includes(type) && parseQuestionToolItem(item);
    const notice = ["functioncall", "customtoolcall", "dynamictoolcall"].includes(type) && isAsyncUserNotice(item);
    if (question || notice) {
      copy.type = "toolCall";
      const nativeAsync = type === "agentmessage" && item.delivery === "async" && Array.isArray(item.questions);
      copy.tool = nativeAsync ? "request_user_input_async" : String(item.tool ?? item.toolName ?? item.name ?? "");
      copy.input = nativeAsync ? JSON.stringify({ questions: item.questions }) : item.input ?? item.command ?? item.arguments;
    }
    return copy;
  });
  let legacyPending: ThreadItem[] = [];
  for (const item of copies) {
    if (item.type.toLowerCase() === "toolcall") {
      calls.set(correlationId(item) || item.id, item);
      if (!correlationId(item)) legacyPending.push(item);
    } else if (["toolcalloutput", "functioncalloutput", "customtoolcalloutput"].includes(item.type.toLowerCase().replace(/_/g, ""))) {
      const id = correlationId(item) || String(item.text ?? "");
      // Old API responses omitted callId on calls. A single outstanding serial
      // call can be associated unambiguously; never guess for parallel calls.
      if (id && !calls.has(id) && legacyPending.length === 1) {
        const call = legacyPending[0];
        call.sourceItemId ??= call.id;
        call.callId = id;
        call.id = id;
        calls.set(id, call);
      }
      legacyPending = [];
    } else {
      legacyPending = [];
    }
  }
  return copies.filter((item) => {
    if (!["toolcalloutput", "functioncalloutput", "customtoolcalloutput"].includes(item.type.toLowerCase().replace(/_/g, ""))) return true;
    const call = calls.get(correlationId(item) || String(item.text ?? ""));
    if (call) {
      call.aggregatedOutput = item.aggregatedOutput ?? String(item.output ?? "");
      call.outputDeferred = item.outputDeferred;
      call.outputItemId = correlationId(item) || item.id;
      call.completedAt = item.timelineAt;
      call.completed = true;
      return false;
    }
    // Unmatched output stays at its source position; it is never a tail item.
    return true;
  });
}

function wrapperSource(item: ThreadItem): string {
  return String(item.input ?? item.command ?? "");
}

/**
 * Code-mode persists its outer `exec` in JSONL, while the live protocol emits
 * the concrete nested tools.  Showing both makes one invocation appear twice.
 * Replace a wrapper only when concrete children are durably present inside its
 * exact call/output interval; old JSONL-only calls therefore remain visible.
 */
export function collapseCodeModeWrappers(items: ThreadItem[]): ThreadItem[] {
  const nested = (item: ThreadItem) => item.type.toLowerCase() === "toolcall"
    && typeof item.sourceItemId === "string"
    && item.sourceItemId.startsWith("exec-");
  const hidden = new Set<ThreadItem>();
  for (const [wrapperIndex, wrapper] of items.entries()) {
    if (wrapper.type.toLowerCase() !== "toolcall" || String(wrapper.tool ?? "").toLowerCase() !== "exec" || !wrapperSource(wrapper).includes("tools.")) continue;
    const start = timelineTime(wrapper);
    const completedAt = Date.parse(String(wrapper.completedAt ?? ""));
    const nextBoundary = items.slice(wrapperIndex + 1).find((item) => !nested(item));
    const boundaryAt = nextBoundary ? timelineTime(nextBoundary) : Infinity;
    const end = Number.isFinite(completedAt) ? completedAt : boundaryAt || Infinity;
    if (!start) continue;
    const concreteChildren = items.filter((item, index) => index > wrapperIndex && nested(item) && timelineTime(item) >= start && timelineTime(item) <= end);
    if (concreteChildren.length) {
      const historyImages = wrapper.aggregatedOutput?.match(/__codex_history_image__:\d+:\d+:(?:png|jpeg|webp|gif)/g) ?? [];
      // The wrapper owns the durable image bytes in JSONL. Move their markers
      // to the concrete view_image calls before hiding that wrapper.
      if (historyImages.length && historyImages.length !== concreteChildren.length) continue;
      concreteChildren.forEach((child, index) => {
        const marker = historyImages[index];
        if (marker && !child.aggregatedOutput?.includes(marker)) {
          child.aggregatedOutput = [child.aggregatedOutput, marker].filter(Boolean).join("\n");
        }
      });
      hidden.add(wrapper);
    }
  }
  return items.filter((item) => !hidden.has(item));
}

export function liveTimelineItems(entries: Array<{
  id: string; kind: "agent" | "tool" | "reasoning"; sourceItemId?: string; startedAt: string; sequence: number;
  text?: string; phase?: "commentary" | "final_answer"; tool?: string; description?: string; input?: string; output?: string; completed?: boolean; streamState?: string; collaboration?: Record<string, unknown>;
}>): ThreadItem[] {
  const items: ThreadItem[] = [];
  const agents = new Map<string, ThreadItem>();
  for (const entry of entries) {
    if (entry.kind === "reasoning") {
      items.push({ id: entry.id, type: "reasoning", text: entry.text, summary: [entry.text ?? ""], completed: entry.completed, timelineAt: entry.startedAt, timelineOrder: entry.sequence, timelineLive: true });
    } else if (entry.kind === "tool") {
      items.push({ id: entry.id, callId: entry.id, sourceItemId: entry.sourceItemId, type: "toolCall", tool: entry.tool, description: entry.description, input: entry.input, aggregatedOutput: entry.output, completed: entry.completed, collaboration: entry.collaboration, timelineAt: entry.startedAt, timelineOrder: entry.sequence, timelineLive: true });
    } else {
      const id = entry.sourceItemId ?? entry.id;
      const existing = agents.get(id);
      if (existing) {
        existing.text = `${existing.text ?? ""}${entry.text ?? ""}`;
        existing.phase = entry.phase ?? existing.phase;
      }
      else {
        const item: ThreadItem = { id, type: "agentMessage", text: entry.text, phase: entry.phase, completed: entry.completed, streamState: entry.streamState, timelineAt: entry.startedAt, timelineOrder: entry.sequence, timelineLive: true };
        items.push(item);
        agents.set(id, item);
      }
    }
  }
  return items.filter(item => item.type !== "agentMessage" ||
    agentMessageDisplay(item.phase, String(item.text ?? ""), item.timelineLive === true && item.completed !== true && item.streamState === "streaming") !== "pending");
}

export function mergeTimelineItems(history: ThreadItem[], updates: ThreadItem[]): ThreadItem[] {
  const canonical = (item: ThreadItem): ThreadItem => ({ ...item, sourceItemId: item.sourceItemId ?? item.id, id: item.type.toLowerCase() === "toolcall" ? correlationId(item) || item.id : item.id });
  const result = history.map(canonical);
  const known = new Map<string, ThreadItem>();
  const remember = (item: ThreadItem, index: number) => {
    known.set(item.id, item);
    if (typeof item.sourceItemId === "string") known.set(item.sourceItemId, item);
    if (item.type.toLowerCase() !== "toolcalloutput" && correlationId(item)) known.set(correlationId(item), item);
  };
  result.forEach(remember);
  const pending: ThreadItem[] = [];
  for (const raw of updates) {
    const item = canonical(raw);
    const previous = known.get(item.id) ?? known.get(String(item.sourceItemId)) ?? (item.type.toLowerCase() !== "toolcalloutput" && correlationId(item) ? known.get(correlationId(item)) : undefined);
    if (!previous) {
      pending.push(item);
      remember(item, 0);
    } else {
      // Shared messages/calls are order anchors even with an older server that
      // does not yet supply timestamps. Never append an earlier segment at tail.
      const index = result.indexOf(previous);
      if (index >= 0 && pending.length) result.splice(index, 0, ...pending.splice(0));
      const previousTime = timelineTime(previous), incomingTime = timelineTime(item);
      const timelineAt = previousTime && incomingTime
        ? (previousTime <= incomingTime ? previous.timelineAt : item.timelineAt)
        : previous.timelineAt ?? item.timelineAt;
      const merged: ThreadItem = { ...previous, ...item, id: previous.id, sourceItemId: previous.sourceItemId, timelineAt };
      if (item.type === "agentMessage" && previous.type === "agentMessage") merged.phase = item.phase ?? previous.phase;
      if (item.type === "reasoning") {
        const text = (value: ThreadItem) => Array.isArray(value.summary)
          ? value.summary.map(p => typeof p === "string" ? p : String((p as Record<string, unknown>)?.text ?? "")).join("\n\n") : String(value.text ?? "");
        const oldText = text(previous), newText = text(item);
        if (!newText || (previous.completed === true && item.completed !== true) || (item.completed !== true && oldText.startsWith(newText))) {
          merged.text = oldText; merged.summary = [oldText];
        }
      }
      if (previous.completed === true) merged.completed = true;
      if (previous.streamState === "completed") merged.streamState = "completed";
      if (previous.streamState === "superseded") merged.streamState = "superseded";
      for (const key of ["input", "command", "output", "aggregatedOutput", "text"] as const) {
        if (!item[key] && previous[key]) (merged as Record<string, unknown>)[key] = previous[key];
      }
      if (item.type === "agentMessage" && previous.streamState === "completed") merged.text = previous.text;
      else if (item.type === "agentMessage" && item.streamState !== "completed" && item.completed !== true && typeof previous.text === "string" && previous.text.startsWith(String(item.text ?? ""))) merged.text = previous.text;
      Object.assign(previous, merged);
    }
  }
  result.push(...pending);
  return result.sort((a, b) => {
    const at = timelineTime(a), bt = timelineTime(b);
    return at && bt ? at - bt || Number(a.timelineOrder ?? 0) - Number(b.timelineOrder ?? 0) : 0;
  });
}
