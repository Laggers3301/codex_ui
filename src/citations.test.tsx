// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const readThreadCitations = vi.fn();
vi.mock("./api", () => ({ readThreadCitations: (...args: unknown[]) => readThreadCitations(...args) }));
const { CitationChip, CitationScope, resetCitationCacheForTests } = await import("./citations");

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  host.className = "messageMarkdown";
  document.body.append(host);
  root = createRoot(host);
  resetCitationCacheForTests();
  readThreadCitations.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function settle() {
  await act(async () => { vi.advanceTimersByTime(60); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

it("resolves a citation to its site and links to the page", async () => {
  readThreadCitations.mockResolvedValue({ data: {
    turn1search0: { url: "https://developer.nvidia.com/blog/?p=91458", title: "Spotlight: Galbot", domain: "developer.nvidia.com" },
    turn1view2: { url: "https://arxiv.org/abs/2505.03233", title: "GraspVLA", domain: "arxiv.org" },
  } });
  act(() => root.render(<CitationScope threadId="t1" projectId="p1"><CitationScope itemId="msg_1"><CitationChip spec="turn1search0,turn1view2" /></CitationScope></CitationScope>));
  expect(host.textContent).toBe("来源");
  await settle();
  expect(readThreadCitations).toHaveBeenCalledWith("t1", ["turn1search0", "turn1view2"], { itemId: "msg_1", projectId: "p1" });
  const link = host.querySelector<HTMLAnchorElement>("a.citationChip")!;
  expect(link.textContent).toBe("developer.nvidia.com");
  expect(link.href).toBe("https://developer.nvidia.com/blog/?p=91458");
  expect(link.target).toBe("_blank");
  const more = host.querySelector<HTMLButtonElement>("button.citationMore")!;
  expect(more.textContent).toBe("+1");
  act(() => more.click());
  expect([...document.querySelectorAll(".citationPopover a")].map(a => (a as HTMLAnchorElement).href)).toEqual([
    "https://developer.nvidia.com/blog/?p=91458", "https://arxiv.org/abs/2505.03233"
  ]);
});

it("batches chips of one answer into a single request and caches the result", async () => {
  readThreadCitations.mockResolvedValue({ data: { turn2search0: { url: "https://a.example/", title: "A", domain: "a.example" } } });
  act(() => root.render(<CitationScope threadId="t2"><CitationChip spec="turn2search0" /><CitationChip spec="turn2search1" /></CitationScope>));
  await settle();
  expect(readThreadCitations).toHaveBeenCalledTimes(1);
  expect(readThreadCitations.mock.calls[0][1]).toEqual(["turn2search0", "turn2search1"]);
  expect(host.querySelector("a.citationChip")?.textContent).toBe("a.example");
  expect(host.querySelector(".citationMissing")?.textContent).toBe("来源");
  act(() => root.render(<CitationScope threadId="t2"><CitationChip spec="turn2search0" /></CitationScope>));
  await settle();
  expect(readThreadCitations).toHaveBeenCalledTimes(1);
});

it("shows file citations without a lookup", () => {
  act(() => root.render(<CitationScope threadId="t3"><CitationChip spec="file~turn0file0" /></CitationScope>));
  expect(host.querySelector(".citationFile")?.textContent).toBe("文件");
  expect(readThreadCitations).not.toHaveBeenCalled();
});
