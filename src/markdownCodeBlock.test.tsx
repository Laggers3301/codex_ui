// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { highlightCode, highlightLanguages } from "./codeHighlight";
import {
  CodeHighlightContext, MarkdownCodeBlock, codeCollapseLineThreshold, codeFenceLanguage, codeLanguageLabel, countCodeLines,
  highlightLanguageFor, reactNodeText, resetCodeHighlightCacheForTests, supportedHighlightGrammars
} from "./markdownCodeBlock";

describe("code fence helpers", () => {
  it("reads the fence language from react-markdown's class name", () => {
    expect(codeFenceLanguage("language-TS")).toBe("ts");
    expect(codeFenceLanguage("hljs language-c++ extra")).toBe("c++");
    expect(codeFenceLanguage(undefined)).toBe("");
  });

  it("maps aliases to grammars that the lazy chunk registers", () => {
    expect(highlightLanguageFor("tsx")).toBe("typescript");
    expect(highlightLanguageFor("sh")).toBe("bash");
    expect(highlightLanguageFor("html")).toBe("xml");
    expect(highlightLanguageFor("toString")).toBeNull();
    expect(highlightLanguageFor("mermaid")).toBeNull();
    for (const grammar of supportedHighlightGrammars()) expect(highlightLanguages).toContain(grammar);
  });

  it("labels known and unknown fences", () => {
    expect(codeLanguageLabel("ts")).toBe("TypeScript");
    expect(codeLanguageLabel("toml")).toBe("TOML");
    expect(codeLanguageLabel("zig")).toBe("zig");
    expect(codeLanguageLabel("")).toBe("代码");
  });

  it("collects text through typography spans and counts lines", () => {
    const node = ["const a = ", createElement("span", { className: "latinWordApostrophe" }, "it's"), "\nnext"];
    expect(reactNodeText(node)).toBe("const a = it's\nnext");
    expect(countCodeLines("a\nb\nc")).toBe(3);
    expect(countCodeLines("")).toBe(0);
  });

  it("returns escaped markup from the grammar", () => {
    const html = highlightCode("<script>alert('x')</script>", "xml") ?? "";
    expect(html).toContain("&lt;");
    expect(html).not.toContain("<script");
    expect(highlightCode("x", "cobol")).toBeNull();
  });
});

describe("MarkdownCodeBlock", () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetCodeHighlightCacheForTests();
    host = document.createElement("div");
    host.className = "messageMarkdown";
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const block = (source: string, language: string | null, highlight = true) => createElement(
    CodeHighlightContext.Provider, { value: highlight },
    createElement(MarkdownCodeBlock, {
      preProps: {},
      renderActions: (readText: () => string) => createElement("button", { type: "button", className: "copy", "data-text": readText() }, "复制"),
      children: createElement("code", { className: language ? `language-${language}` : undefined }, source)
    })
  );
  const settle = async () => {
    for (let i = 0; i < 20 && !host.querySelector("code.hljs"); i++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    }
  };

  it("shows the language and the actions in a header", () => {
    act(() => root.render(block("const a = 1;", "ts")));
    expect(host.querySelector(".markdownCodeHeader .markdownCodeLanguage")?.textContent).toBe("TypeScript");
    expect(host.querySelector(".markdownCodeHeader .copy")).not.toBeNull();
    expect(host.querySelector(".markdownCodeToggle")).toBeNull();
  });

  it("folds long blocks and toggles them open and closed", () => {
    const lines = codeCollapseLineThreshold + 5;
    act(() => root.render(block(Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n"), "text")));
    const frame = host.querySelector(".markdownCodeBlock")!;
    const toggle = host.querySelector<HTMLButtonElement>(".markdownCodeToggle")!;
    expect(frame.getAttribute("data-collapsed")).toBe("true");
    expect(toggle.textContent).toBe(`展开全部（${lines} 行）`);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(host.querySelector("pre")!.id);
    act(() => toggle.click());
    expect(frame.hasAttribute("data-collapsed")).toBe(false);
    expect(toggle.textContent).toBe("收起");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("colours finished code once the grammar chunk loads, keeping the text", async () => {
    act(() => root.render(block("const answer: number = 42; // done", "ts")));
    await settle();
    const code = host.querySelector("pre code")!;
    expect(code.classList.contains("hljs")).toBe(true);
    expect(code.classList.contains("language-ts")).toBe(true);
    expect(code.querySelector(".hljs-keyword")?.textContent).toBe("const");
    expect(code.textContent).toBe("const answer: number = 42; // done");
  });

  it("leaves streaming and unsupported code plain", async () => {
    act(() => root.render(block("const streaming = true;", "ts", false)));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(host.querySelector("code.hljs")).toBeNull();
    act(() => root.render(block("print 'x'", "cobol")));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(host.querySelector("code.hljs")).toBeNull();
    expect(host.querySelector(".markdownCodeLanguage")?.textContent).toBe("cobol");
  });
});
