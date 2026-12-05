import { describe, expect, it } from "vitest";
import { searchFallbackCursors, searchFallbackNotice } from "./searchLocateFallback";

describe("searchFallbackNotice", () => {
  it("explains the reason and where the view landed instead of only asking for a retry", () => {
    const text = searchFallbackNotice("page-failed", "latest");
    expect(text).toContain("历史页加载失败");
    expect(text).toContain("最近能加载的一页");
    expect(text).not.toBe("暂时无法定位这条消息，请重试搜索。");
    expect(searchFallbackNotice("not-in-page", "nearby")).toContain("附近");
    expect(searchFallbackNotice("not-rendered", "turn")).toContain("所在的轮次");
  });
});

describe("searchFallbackCursors", () => {
  it("tries the hit's own page cursor before the latest page", () => {
    expect(searchFallbackCursors(["window"], "server-page")).toEqual(["server-page", undefined]);
  });

  it("skips pages that already failed", () => {
    expect(searchFallbackCursors(["server-page"], "server-page")).toEqual([undefined]);
    expect(searchFallbackCursors(["window", undefined], undefined)).toEqual([]);
  });
});
