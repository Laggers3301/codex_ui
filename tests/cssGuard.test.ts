import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * CSS 守护：`!important` 总数与 styles.css 里的重复选择器只允许减少，不允许增加。
 *
 * 基线取自 2026-12-05 的 main（39bbafa）；重复选择器的计数已用 postcss 独立核对过。
 * 主动清理后下调基线：
 *   1. 在 frontend 目录运行 `npx vitest run tests/cssGuard.test.ts`；数值低于基线时测试照常通过，并打印当前值；
 *   2. 把下面对应的常量改成打印出的新值，和清理改动放在同一个提交里。
 * 不要为了让新代码通过而上调基线。确实需要新的 `!important` 或重复规则时，先在别处清掉等量的旧写法。
 */
const BASELINE = {
  /** frontend/src 下所有 .css 中的 `!important` 个数（不含注释）。 */
  importantDeclarations: 1628,
  /** styles.css 中在同一 @media/@supports 上下文里出现在不止一个规则块的选择器个数。 */
  duplicatedSelectors: 499,
  /** 上述选择器多出来的定义次数之和（出现 n 次计 n-1），合并或删除重复块会让它下降。 */
  redundantSelectorDefinitions: 775
};

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

function countImportant(css: string): number {
  return stripComments(css).match(/!\s*important\b/gi)?.length ?? 0;
}

/** Split a selector list on top-level commas only (keeps `:is(.a, .b)` intact). */
function splitSelectorList(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = "", current = "";
  for (const character of prelude) {
    if (quote) { if (character === quote) quote = ""; }
    else if (character === '"' || character === "'") quote = character;
    else if (character === "(" || character === "[") depth += 1;
    else if (character === ")" || character === "]") depth -= 1;
    else if (character === "," && depth === 0) { parts.push(current); current = ""; continue; }
    current += character;
  }
  parts.push(current);
  return parts
    .map(part => part.trim().replace(/\s+/g, " ").replace(/\s*([>+~])\s*/g, " $1 "))
    .filter(Boolean);
}

const groupingAtRules = new Set(["media", "supports", "container", "layer", "scope", "document"]);

/**
 * Count rule blocks per selector, keyed by the enclosing grouping at-rules, so a
 * responsive override inside @media is not a duplicate of the base rule.
 * Keyframe steps, @font-face and other non-selector blocks are ignored.
 */
function selectorDefinitions(css: string): Map<string, number> {
  const counts = new Map<string, number>();
  const stack: Array<{ kind: "group" | "rule" | "opaque"; context: string }> = [];
  let buffer = "", quote = "";
  const context = () => stack.at(-1)?.context ?? "";
  for (const character of stripComments(css)) {
    if (quote) { buffer += character; if (character === quote) quote = ""; continue; }
    if (character === '"' || character === "'") { quote = character; buffer += character; continue; }
    if (character === ";") { buffer = ""; continue; }
    if (character === "}") { stack.pop(); buffer = ""; continue; }
    if (character !== "{") { buffer += character; continue; }
    const prelude = buffer.trim().replace(/\s+/g, " ");
    buffer = "";
    const parent = stack.at(-1);
    if (parent?.kind === "opaque") { stack.push({ kind: "opaque", context: context() }); continue; }
    if (prelude.startsWith("@")) {
      const name = /^@([\w-]+)/.exec(prelude)?.[1]?.toLowerCase() ?? "";
      stack.push(groupingAtRules.has(name) ? { kind: "group", context: `${context()}${prelude} | ` } : { kind: "opaque", context: context() });
      continue;
    }
    // Nested style rules (CSS nesting) are keyed under their parent selector.
    const ruleContext = parent?.kind === "rule" ? `${parent.context}& ` : context();
    for (const selector of new Set(splitSelectorList(prelude))) {
      const key = `${ruleContext}${selector}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    stack.push({ kind: "rule", context: `${ruleContext}${prelude} ` });
  }
  return counts;
}

function duplicateStats(css: string) {
  const repeated = [...selectorDefinitions(css)].filter(([, count]) => count > 1);
  return {
    duplicatedSelectors: repeated.length,
    redundantSelectorDefinitions: repeated.reduce((sum, [, count]) => sum + count - 1, 0),
    worst: repeated.sort((left, right) => right[1] - left[1]).slice(0, 5).map(([selector, count]) => `${count}× ${selector}`)
  };
}

function cssFiles(): string[] {
  return (fs.readdirSync(sourceRoot, { recursive: true }) as string[])
    .filter(file => file.endsWith(".css"))
    .map(file => path.join(sourceRoot, file))
    .sort();
}

describe("CSS guard helpers", () => {
  it("ignores comments and counts spaced or upper-case !important", () => {
    expect(countImportant("a{color:red!important;margin:0 ! IMPORTANT}/* x !important */")).toBe(2);
  });

  it("counts selectors per block and at-rule context, skipping keyframes and font-face", () => {
    const css = `
      .a, .b { color: red }
      .a{color:blue}
      .b > .c, .b>.c { x: 1 }
      .b >  .c { x: 2 }
      :is(.a, .d) { x: 1 }
      @media (max-width: 600px) { .a { x: 1 } .a { x: 2 } }
      @keyframes spin { from { opacity: 0 } from { opacity: 1 } }
      @font-face { font-family: x; src: url("a{b}.woff") }
      .e::after { content: "}" }
      .e::after { content: "{" }
      /* .a { } */
    `;
    expect(Object.fromEntries(selectorDefinitions(css))).toEqual({
      ".a": 2, ".b": 1, ".b > .c": 2, ":is(.a, .d)": 1, ".e::after": 2,
      "@media (max-width: 600px) | .a": 2
    });
    expect(duplicateStats(css)).toMatchObject({ duplicatedSelectors: 4, redundantSelectorDefinitions: 4 });
  });
});

describe("CSS guard (baseline may only go down)", () => {
  it("does not add !important declarations under frontend/src", () => {
    const perFile = cssFiles().map(file => [path.relative(sourceRoot, file), countImportant(fs.readFileSync(file, "utf8"))] as const);
    const total = perFile.reduce((sum, [, count]) => sum + count, 0);
    if (total < BASELINE.importantDeclarations) {
      console.info(`CSS guard: !important ${BASELINE.importantDeclarations} -> ${total}; lower BASELINE.importantDeclarations to ${total}.`);
    }
    const top = [...perFile].sort((left, right) => right[1] - left[1]).slice(0, 8).map(([file, count]) => `${file}: ${count}`).join(", ");
    expect(total, `!important total rose above the baseline (${BASELINE.importantDeclarations}). Largest files: ${top}`).toBeLessThanOrEqual(BASELINE.importantDeclarations);
  });

  it("does not add duplicated selector definitions to styles.css", () => {
    const stats = duplicateStats(fs.readFileSync(path.join(sourceRoot, "styles.css"), "utf8"));
    for (const key of ["duplicatedSelectors", "redundantSelectorDefinitions"] as const) {
      if (stats[key] < BASELINE[key]) console.info(`CSS guard: ${key} ${BASELINE[key]} -> ${stats[key]}; lower BASELINE.${key} to ${stats[key]}.`);
    }
    const hint = `Extend an existing rule instead of repeating its selector. Most repeated: ${stats.worst.join("; ")}`;
    expect(stats.duplicatedSelectors, hint).toBeLessThanOrEqual(BASELINE.duplicatedSelectors);
    expect(stats.redundantSelectorDefinitions, hint).toBeLessThanOrEqual(BASELINE.redundantSelectorDefinitions);
  });
});
