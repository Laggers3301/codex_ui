import remend from "remend";
import { describe, expect, it } from "vitest";
import { remendStreamingMarkdown } from "./streamRemend";

describe("remendStreamingMarkdown", () => {
  it("does not treat tildes inside a link destination as an open strikethrough", () => {
    const text = "看[闲鱼](https://m.tb.cn/h.abc?tk=xy3tS6Ew~~/)\n\n实际签约时优先选择能现场看房的房源。";
    expect(remend(text, { linkMode: "text-only" }).endsWith("~~")).toBe(true);
    expect(remendStreamingMarkdown(text)).toBe(text);
  });
  it("leaves bare URLs, underscores and single tildes in URLs untouched", () => {
    const text = "地址 https://example.com/a_b/~user/x~~y 之后继续 *强调";
    const out = remendStreamingMarkdown(text);
    expect(out.startsWith("地址 https://example.com/a_b/~user/x~~y 之后继续 *强调")).toBe(true);
    expect(out.endsWith("*")).toBe(true);
  });
  it("keeps destinations with balanced parentheses intact", () => {
    const text = "[维基](https://en.wikipedia.org/wiki/A_(b)~~) 后文";
    expect(remendStreamingMarkdown(text)).toBe(text);
  });
  it("still closes real open delimiters while streaming", () => {
    expect(remendStreamingMarkdown("这是~~正在写")).toBe("这是~~正在写~~");
    expect(remendStreamingMarkdown("前文 **加粗")).toBe("前文 **加粗**");
    expect(remendStreamingMarkdown("见 [链接](https://example.com) 和 `代码")).toBe("见 [链接](https://example.com) 和 `代码`");
  });
  it("keeps remend's handling of a link whose destination is still streaming", () => {
    const text = "已有 [链接](https://exam";
    expect(remendStreamingMarkdown(text)).toBe(remend(text, { linkMode: "text-only" }));
  });
  it("is unchanged from remend when there is no URL", () => {
    for (const text of ["普通文字", "| A | B |\n|---|---|", "价格 20~25 元"]) {
      expect(remendStreamingMarkdown(text)).toBe(remend(text, { linkMode: "text-only" }));
    }
  });
});
