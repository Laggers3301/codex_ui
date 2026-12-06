import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractCitationSources, isCitationRef, resolveCitationRefs, setCitationIndexPathForTests } from "./citationIndex.js";

const S = "", M = "", E = "";
const searchEnd = (ref: string, url: string, title: string) => JSON.stringify({
  timestamp: "2026-12-06T04:40:27.512Z", type: "event_msg",
  payload: { type: "web_search_end", call_id: "exec-1", query: "q", results: [{ type: "text_result", domain: new URL(url).hostname, ref_id: ref, snippet: "…", title, url }] }
});
const toolOutput = (text: string) => JSON.stringify({
  timestamp: "2026-12-06T04:40:27.518Z", type: "response_item",
  payload: { type: "custom_tool_call_output", call_id: "exec-1", output: JSON.stringify([{ type: "input_text", text }]) }
});

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "citations-"));
  setCitationIndexPathForTests(path.join(dir, "index.sqlite"));
});
afterEach(() => {
  setCitationIndexPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("citation sources", () => {
  it("reads structured web search results", () => {
    expect(extractCitationSources(searchEnd("turn23search6", "https://developer.nvidia.com/blog/?p=91458", "Spotlight: Galbot"))).toEqual([
      ["turn23search6", { url: "https://developer.nvidia.com/blog/?p=91458", title: "Spotlight: Galbot", domain: "developer.nvidia.com" }]
    ]);
  });

  it("reads opened pages from the tool output text, including URLs with parentheses", () => {
    const text = `Script completed\nOutput:\nGraspVLA | Project Page (https://pku-epic.github.io/GraspVLA-web/)\n${S}cite${M}turn20view0${E} [wordlim: 200]\n\nFoo (bar) - Wikipedia (https://en.wikipedia.org/wiki/Foo_(bar))\n${S}cite${M}turn20view1${E} body`;
    const found = Object.fromEntries(extractCitationSources(toolOutput(text)));
    expect(found.turn20view0).toEqual({ url: "https://pku-epic.github.io/GraspVLA-web/", title: "GraspVLA | Project Page", domain: "pku-epic.github.io" });
    expect(found.turn20view1?.url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });

  it("rejects non-web URLs and malformed refs", () => {
    expect(extractCitationSources(searchEnd("turn1search0", "https://example.com", "ok").replace("https://example.com", "javascript:alert(1)"))).toEqual([]);
    expect(isCitationRef("turn1search0")).toBe(true);
    expect(isCitationRef("../etc/passwd")).toBe(false);
  });

  it("resolves the latest source at or before a message and scans appended records incrementally", async () => {
    const file = path.join(dir, "rollout.jsonl");
    const first = searchEnd("turn0search0", "https://first.example/a", "First") + "\n";
    fs.writeFileSync(file, first + JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant" } }) + "\n");
    const messageOffset = Buffer.byteLength(first);
    expect(await resolveCitationRefs(file, ["turn0search0", "turn9search9"])).toEqual({
      turn0search0: { url: "https://first.example/a", title: "First", domain: "first.example" }
    });
    // After a compaction the numbering restarts: a later turn0search0 must not
    // rewrite the earlier answer's citation.
    fs.appendFileSync(file, searchEnd("turn0search0", "https://second.example/b", "Second") + "\n");
    expect((await resolveCitationRefs(file, ["turn0search0"], messageOffset)).turn0search0?.url).toBe("https://first.example/a");
    expect((await resolveCitationRefs(file, ["turn0search0"])).turn0search0?.url).toBe("https://second.example/b");
  });

  it("ignores an unterminated last line until it is complete, and rescans a replaced file", async () => {
    const file = path.join(dir, "rollout.jsonl");
    const line = searchEnd("turn2search1", "https://late.example/", "Late");
    fs.writeFileSync(file, line.slice(0, 40));
    expect(await resolveCitationRefs(file, ["turn2search1"])).toEqual({});
    fs.appendFileSync(file, line.slice(40) + "\n");
    expect((await resolveCitationRefs(file, ["turn2search1"])).turn2search1?.title).toBe("Late");
    fs.rmSync(file);
    fs.writeFileSync(file, searchEnd("turn2search1", "https://replaced.example/", "Replaced") + "\n");
    expect((await resolveCitationRefs(file, ["turn2search1"])).turn2search1?.url).toBe("https://replaced.example/");
  });
});

describe("source URL corrections", () => {
  it("rewrites the mangled GitHub Fastly host the search index sometimes returns", () => {
    const [[, source]] = extractCitationSources(searchEnd("turn26search6", "https://ithub.global.ssl.fastly.net/GalaxyGeneralRobotics/Click-and-Traverse", "GitHub - Click-and-Traverse"));
    expect(source).toEqual({ url: "https://github.com/GalaxyGeneralRobotics/Click-and-Traverse", title: "GitHub - Click-and-Traverse", domain: "github.com" });
  });
});
