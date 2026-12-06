// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLastThread, readThreadLocation, threadLocationUrl, writeLastThread, writeThreadLocation } from "./threadLocation";

/** Node's own (file-less) localStorage shadows jsdom's here; tests get a plain in-memory Storage. */
class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
}
beforeEach(() => { vi.stubGlobal("localStorage", new MemoryStorage()); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("thread location", () => {
  it("reads and builds ?project=&thread= while keeping other parameters", () => {
    expect(readThreadLocation("?project=p&thread=t")).toEqual({ projectId: "p", threadId: "t" });
    expect(readThreadLocation("?project=p")).toEqual({ projectId: "p", threadId: null });
    expect(readThreadLocation("?thread=t")).toBeNull();
    expect(threadLocationUrl({ projectId: "p2", threadId: null }, { pathname: "/", search: "?mobile-ui=legacy&thread=t&project=p", hash: "#x" })).toBe("/?project=p2&mobile-ui=legacy#x");
  });

  it("pushes a history entry per conversation switch and replaces within one", () => {
    history.replaceState(null, "", "/?project=p&thread=t1");
    const before = history.length;
    expect(writeThreadLocation({ projectId: "p", threadId: "t1" }, "push")).toBe("none");
    expect(writeThreadLocation({ projectId: "p", threadId: "t2" }, "push")).toBe("push");
    expect(history.length).toBe(before + 1);
    expect(location.search).toBe("?project=p&thread=t2");
    history.replaceState({ mobileUiLayer: "fence" }, "", location.href);
    expect(writeThreadLocation({ projectId: "p", threadId: "t3" }, "replace")).toBe("replace");
    expect(history.length).toBe(before + 1);
    expect(history.state).toEqual({ mobileUiLayer: "fence" });
  });

  it("remembers the last conversation per user", () => {
    writeLastThread(localStorage, "gyj", { projectId: "p", threadId: "t" });
    expect(readLastThread(localStorage, "gyj")).toEqual({ projectId: "p", threadId: "t" });
    expect(readLastThread(localStorage, "lzc")).toBeNull();
    writeLastThread(localStorage, "gyj", null);
    expect(readLastThread(localStorage, "gyj")).toBeNull();
  });
});
