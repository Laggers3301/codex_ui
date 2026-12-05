import { afterEach, describe, expect, it, vi } from "vitest";
import { currentEntryScript, entryScriptFromHtml, watchForNewVersion } from "./newVersionCheck";

const page = (entry: string) => `<!doctype html><html><head><script>inline()</script>
<script type="module" crossorigin src="${entry}"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor-react-2w25CDCr.js"></head><body><div id="root"></div></body></html>`;

describe("entry detection", () => {
  it("reads the hashed entry module from index.html", () => {
    expect(entryScriptFromHtml(page("/assets/index-ChW9yG-0.js"))).toBe("/assets/index-ChW9yG-0.js");
    expect(entryScriptFromHtml(page("https://pool.example/assets/index-B.js?x=1"))).toBe("/assets/index-B.js");
    expect(entryScriptFromHtml('<script type="module" src="/src/main.tsx"></script>')).toBeNull();
    expect(entryScriptFromHtml("<html><body>请先登录</body></html>")).toBeNull();
  });

  it("reads the entry this page was loaded from", () => {
    const doc = { querySelectorAll: () => [{ getAttribute: () => "/assets/index-A.js" }] } as unknown as Document;
    expect(currentEntryScript(doc)).toBe("/assets/index-A.js");
  });
});

describe("watchForNewVersion", () => {
  afterEach(() => { vi.useRealTimers(); });

  function visibilityDoc() {
    const listeners = new Set<() => void>();
    const doc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (_: string, listener: () => void) => { listeners.add(listener); },
      removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener); },
      set(state: DocumentVisibilityState) { doc.visibilityState = state; listeners.forEach((listener) => listener()); },
      listeners
    };
    return doc;
  }

  it("checks every interval while visible and reports a changed entry once", async () => {
    vi.useFakeTimers();
    const doc = visibilityDoc();
    const fetchIndex = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(page("/assets/index-A.js"))
      .mockResolvedValueOnce(page("/assets/index-B.js"));
    const onNewVersion = vi.fn();
    watchForNewVersion({ currentEntry: "/assets/index-A.js", onNewVersion, fetchIndex, intervalMs: 1000, doc: doc as unknown as Document, now: Date.now });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchIndex).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchIndex).toHaveBeenCalledTimes(1);
    expect(onNewVersion).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onNewVersion).toHaveBeenCalledWith("/assets/index-B.js");
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchIndex).toHaveBeenCalledTimes(2);
    expect(doc.listeners.size).toBe(0);
  });

  it("does not check while hidden and catches up when visible again", async () => {
    vi.useFakeTimers();
    const doc = visibilityDoc();
    const fetchIndex = vi.fn(async () => page("/assets/index-A.js"));
    const stop = watchForNewVersion({ currentEntry: "/assets/index-A.js", onNewVersion: vi.fn(), fetchIndex, intervalMs: 1000, doc: doc as unknown as Document, now: Date.now });
    doc.set("hidden");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchIndex).not.toHaveBeenCalled();
    doc.set("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchIndex).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchIndex).toHaveBeenCalledTimes(1);
  });

  it("ignores failed reads and pages without a built entry", async () => {
    vi.useFakeTimers();
    const doc = visibilityDoc();
    const fetchIndex = vi.fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("<html>login</html>")
      .mockResolvedValueOnce(null);
    const onNewVersion = vi.fn();
    const stop = watchForNewVersion({ currentEntry: "/assets/index-A.js", onNewVersion, fetchIndex, intervalMs: 1000, doc: doc as unknown as Document, now: Date.now });
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchIndex).toHaveBeenCalledTimes(3);
    expect(onNewVersion).not.toHaveBeenCalled();
    stop();
  });
});
