import type { ThreadItem } from "./types";

/** Attach a live diff to its tools without mutating the timeline.
 * The completed-turn review card is rendered separately after the answer. */
export function placeTurnFileChangeEntry(
  items: ThreadItem[],
  entry: ThreadItem,
  isBundleTool: (item: ThreadItem) => boolean,
  isUser: (item: ThreadItem) => boolean
): ThreadItem[] {
  let after = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (isBundleTool(items[i])) { after = i; break; }
    if (after < 0 && isUser(items[i])) after = i;
  }
  return [...items.slice(0, after + 1), entry, ...items.slice(after + 1)];
}
