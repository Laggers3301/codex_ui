// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type * as Api from "./api";

// Node 25 ships its own incomplete localStorage global; give api.ts a plain one before it loads.
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
const { UPLOAD_MAX_FILE_BYTES, uploadLimitError, uploadProjectFiles } = await import("./api") as typeof Api;

afterEach(() => { vi.restoreAllMocks(); });

const fake = (name: string, size: number) => ({ name, size }) as File;

it("refuses an over-limit upload before sending a single byte", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 201 }));
  await expect(uploadProjectFiles("project", [fake("IMG_0001.MOV", UPLOAD_MAX_FILE_BYTES + 1)])).rejects.toThrow("「IMG_0001.MOV」超过 64 MB");
  await expect(uploadProjectFiles("project", Array.from({ length: 13 }, (_, index) => fake(`p${index}.jpg`, 10)))).rejects.toThrow("一次最多上传 12 个文件");
  expect(fetch).not.toHaveBeenCalled();
  await uploadProjectFiles("project", [new File(["jpeg"], "photo.jpg")]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("names at most three oversized files and accepts files exactly at the limit", () => {
  expect(uploadLimitError([fake("a", UPLOAD_MAX_FILE_BYTES)])).toBeNull();
  const message = uploadLimitError(["a", "b", "c", "d"].map(name => fake(name, UPLOAD_MAX_FILE_BYTES + 1)));
  expect(message).toBe("「a」、「b」、「c」 等 4 个文件超过 64 MB，未上传。请压缩或拆分后再试。");
});
