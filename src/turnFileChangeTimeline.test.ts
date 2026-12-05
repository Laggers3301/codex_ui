import { expect, it } from "vitest";
import { placeTurnFileChangeEntry } from "./turnFileChangeTimeline";
import type { ThreadItem } from "./types";

const user = { type: "userMessage", id: "u" };
const tool = { type: "toolCall", id: "t", tool: "exec" };
const question = { type: "toolCall", id: "q", tool: "request_user_input" };
const assistant = { type: "agentMessage", id: "a" };
const review = { type: "fileChange", id: "turn-changes:test", changes: [{ path: "a.txt", diff: "+added" }] };
const place = (items: ThreadItem[]) => placeTurnFileChangeEntry(items, review,
  item => item.type === "toolCall" && item.tool !== "request_user_input",
  item => item.type === "userMessage");

it("keeps the diff inside the last regular tool group without altering the original timeline", () => {
  const source = [user, tool, assistant, question];
  expect(place(source)).toEqual([user, tool, review, assistant, question]);
  expect(source).toEqual([user, tool, assistant, question]);
});

it("gives a diff-only turn a regular tool item before the answer", () => {
  expect(place([user, assistant])).toEqual([user, review, assistant]);
  expect(place([assistant])).toEqual([review, assistant]);
});
