// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerDraftStore, DRAFT_LIMIT, draftStorageKey, newThreadDraftKey, pruneDrafts, type DraftUpload } from "./composerDrafts";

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
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("composer drafts", () => {
  const upload = (name: string, extra: Partial<DraftUpload> = {}): DraftUpload => ({ name, path: `/tmp/${name}`, relativePath: `u/${name}`, size: 1, mime: "text/plain", rawUrl: `/raw/${name}`, isImage: false, sourceFile: null, ...extra });

  it("keeps drafts per conversation and persists text and uploaded metadata after the debounce", () => {
    vi.useFakeTimers();
    const store = new ComposerDraftStore(localStorage, "gyj", 500);
    store.write("t1", { text: "会话一的草稿", uploads: [upload("a.txt"), upload("b.txt", { uploading: true, rawUrl: "" })] });
    expect(store.read("t1")?.text).toBe("会话一的草稿");
    expect(localStorage.getItem(draftStorageKey("gyj", "t1"))).toBeNull();
    vi.advanceTimersByTime(500);
    const saved = JSON.parse(localStorage.getItem(draftStorageKey("gyj", "t1"))!);
    expect(saved.text).toBe("会话一的草稿");
    expect(saved.uploads.map((entry: DraftUpload) => entry.name)).toEqual(["a.txt"]);
    expect(saved.uploads[0].sourceFile).toBeUndefined();
    const reloaded = new ComposerDraftStore(localStorage, "gyj");
    expect(reloaded.read("t1")).toEqual({ text: "会话一的草稿", uploads: [{ ...upload("a.txt") }] });
    expect(reloaded.read("t2")).toBeNull();
  });

  it("deletes a draft when it is emptied (sent or cleared)", () => {
    vi.useFakeTimers();
    const store = new ComposerDraftStore(localStorage, "gyj", 500);
    store.write(newThreadDraftKey("p1"), { text: "hello", uploads: [] });
    store.flush();
    expect(localStorage.getItem(draftStorageKey("gyj", "new:p1"))).not.toBeNull();
    store.write("new:p1", { text: "  ", uploads: [] });
    expect(store.read("new:p1")).toBeNull();
    vi.advanceTimersByTime(500);
    expect(localStorage.getItem(draftStorageKey("gyj", "new:p1"))).toBeNull();
  });

  it("settles an upload that finished after its conversation was left", () => {
    const store = new ComposerDraftStore(localStorage, "gyj");
    const pending = upload("c.txt", { uploading: true, rawUrl: "" });
    store.write("t1", { text: "", uploads: [pending] });
    store.updateUploads(list => list.map(entry => entry === pending ? upload("c.txt") : entry));
    expect(store.read("t1")?.uploads[0]?.uploading).toBeUndefined();
    expect(store.read("t1")?.uploads[0]?.rawUrl).toBe("/raw/c.txt");
  });

  it("keeps only the newest drafts of a user", () => {
    for (let index = 0; index < DRAFT_LIMIT + 5; index += 1) {
      localStorage.setItem(draftStorageKey("gyj", `t${index}`), JSON.stringify({ v: 1, savedAt: index, text: `d${index}`, uploads: [] }));
    }
    localStorage.setItem(draftStorageKey("other", "t0"), JSON.stringify({ v: 1, savedAt: 0, text: "x", uploads: [] }));
    pruneDrafts(localStorage, "gyj");
    expect(localStorage.getItem(draftStorageKey("gyj", "t0"))).toBeNull();
    expect(localStorage.getItem(draftStorageKey("gyj", `t${DRAFT_LIMIT + 4}`))).not.toBeNull();
    expect(localStorage.getItem(draftStorageKey("other", "t0"))).not.toBeNull();
  });
});
