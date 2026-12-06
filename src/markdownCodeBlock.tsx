import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

/** False while an answer is still streaming: its code is highlighted once the answer is complete. */
export const CodeHighlightContext = createContext(true);

/** Blocks longer than this many lines start folded behind “展开全部”. */
export const codeCollapseLineThreshold = 25;
/** Longer sources are left plain rather than tokenised on the main thread. */
const highlightSourceLimit = 120_000;
const highlightCacheLimit = 400;

// Fence name -> grammar registered in codeHighlight.ts (the lazy chunk).
const highlightLanguageAliases: Record<string, string> = {
  ts: "typescript", typescript: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", javascript: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json",
  bash: "bash", sh: "bash", shell: "bash", zsh: "bash",
  python: "python", py: "python", python3: "python",
  css: "css",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", xhtml: "xml", vue: "xml",
  sql: "sql",
  diff: "diff", patch: "diff",
  yaml: "yaml", yml: "yaml",
  go: "go", golang: "go",
  rust: "rust", rs: "rust",
  java: "java",
  c: "c", h: "c",
  cpp: "cpp", "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp"
};

const languageLabels: Record<string, string> = {
  ts: "TypeScript", typescript: "TypeScript", tsx: "TSX", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", javascript: "JavaScript", jsx: "JSX", mjs: "JavaScript", cjs: "JavaScript",
  json: "JSON", jsonc: "JSON", json5: "JSON5",
  bash: "Bash", sh: "Shell", shell: "Shell", zsh: "Zsh", console: "Console",
  python: "Python", py: "Python", python3: "Python",
  css: "CSS", html: "HTML", htm: "HTML", xml: "XML", svg: "SVG", xhtml: "XHTML", vue: "Vue",
  sql: "SQL", diff: "Diff", patch: "Patch", yaml: "YAML", yml: "YAML",
  go: "Go", golang: "Go", rust: "Rust", rs: "Rust", java: "Java",
  c: "C", h: "C", cpp: "C++", "c++": "C++", cc: "C++", cxx: "C++", hpp: "C++", hh: "C++",
  text: "文本", txt: "文本", plaintext: "文本", markdown: "Markdown", md: "Markdown", mermaid: "Mermaid",
  toml: "TOML", ini: "INI", dockerfile: "Dockerfile", powershell: "PowerShell", ps1: "PowerShell", latex: "LaTeX", tex: "LaTeX"
};

export function codeFenceLanguage(className: string | undefined): string {
  return /(?:^|\s)language-(\S+)/i.exec(className ?? "")?.[1]?.toLowerCase() ?? "";
}

export function highlightLanguageFor(fence: string): string | null {
  return Object.hasOwn(highlightLanguageAliases, fence) ? highlightLanguageAliases[fence] : null;
}

export function supportedHighlightGrammars(): string[] {
  return [...new Set(Object.values(highlightLanguageAliases))].sort();
}

export function codeLanguageLabel(fence: string): string {
  if (!fence) return "代码";
  return Object.hasOwn(languageLabels, fence) ? languageLabels[fence] : fence;
}

/** Text of rendered markdown children (typography and reveal spans included). */
export function reactNodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return reactNodeText(node.props.children);
  return "";
}

export function countCodeLines(text: string): number {
  return text ? text.split("\n").length : 0;
}

type Highlighter = typeof import("./codeHighlight");
let highlighter: Highlighter | null = null;
let highlighterLoad: Promise<Highlighter | null> | null = null;
const highlightCache = new Map<string, string | null>();

function loadHighlighter(): Promise<Highlighter | null> {
  highlighterLoad ??= import("./codeHighlight").then(
    (module) => (highlighter = module),
    () => { highlighterLoad = null; return null; }
  );
  return highlighterLoad;
}

function highlightNow(key: string, source: string, language: string): string | null {
  const cached = highlightCache.get(key);
  if (cached !== undefined || !highlighter) return cached ?? null;
  const html = highlighter.highlightCode(source, language);
  highlightCache.set(key, html);
  if (highlightCache.size > highlightCacheLimit) highlightCache.delete(highlightCache.keys().next().value as string);
  return html;
}

function whenIdle(callback: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(callback, { timeout: 600 });
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(callback, 16);
  return () => window.clearTimeout(id);
}

/** Highlighted HTML once the grammar chunk has loaded; null while streaming, unsupported or pending. */
function useHighlightedCode(source: string, language: string | null, enabled: boolean): string | null {
  const key = enabled && language && source && source.length <= highlightSourceLimit ? `${language}\u0000${source}` : "";
  // A remount (virtualised scrolling, revisiting a thread) reuses the cached tokens in its first paint.
  const [state, setState] = useState(() => ({ key, html: key ? highlightCache.get(key) ?? null : null }));
  useEffect(() => {
    if (!key || !language) return;
    if (highlightCache.has(key)) {
      const html = highlightCache.get(key) ?? null;
      setState((current) => current.key === key && current.html === html ? current : { key, html });
      return;
    }
    let cancelled = false;
    let cancelIdle = () => {};
    void loadHighlighter().then((loaded) => {
      if (cancelled || !loaded) return;
      cancelIdle = whenIdle(() => {
        if (!cancelled) setState({ key, html: highlightNow(key, source, language) });
      });
    });
    return () => { cancelled = true; cancelIdle(); };
  }, [key, language, source]);
  if (!key) return null;
  return state.key === key ? state.html : highlightCache.get(key) ?? null;
}

export function resetCodeHighlightCacheForTests() {
  highlightCache.clear();
}

type CodeElement = ReactElement<{ className?: string; children?: ReactNode }>;

/**
 * Fenced code inside rendered markdown: a header with the language and the
 * block's actions, syntax colours once the answer is complete, and long blocks
 * folded so the transcript, not the block, is what scrolls.
 */
export function MarkdownCodeBlock({ preProps, children, renderActions }: {
  preProps: ComponentPropsWithoutRef<"pre">;
  children: ReactNode;
  renderActions: (readText: () => string) => ReactNode;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const readText = useCallback(() => preRef.current?.textContent ?? "", []);
  const highlightEnabled = useContext(CodeHighlightContext);
  const code = Children.toArray(children).find((child): child is CodeElement => isValidElement(child) && child.type === "code");
  const fence = codeFenceLanguage(code?.props.className);
  const source = reactNodeText(code ? code.props.children : children);
  const lineCount = countCodeLines(source);
  const collapsible = lineCount > codeCollapseLineThreshold;
  const [expanded, setExpanded] = useState(false);
  const html = useHighlightedCode(source, highlightLanguageFor(fence), highlightEnabled && Boolean(code));
  const generatedId = useId();
  const preId = preProps.id ?? `code-${generatedId.replace(/:/g, "")}`;
  const toggle = () => {
    setExpanded((value) => !value);
    // Folding a block read to its end would leave the reader far below it.
    if (expanded) window.requestAnimationFrame(() => toggleRef.current?.scrollIntoView({ block: "nearest" }));
  };
  return (
    <div className="markdownCopyFrame markdownCodeCopyFrame markdownCodeBlock" data-collapsed={collapsible && !expanded ? "true" : undefined}>
      <div className="markdownCodeHeader">
        <span className="markdownCodeLanguage">{codeLanguageLabel(fence)}</span>
        <span className="markdownCodeActions">{renderActions(readText)}</span>
      </div>
      <pre {...preProps} id={preId} ref={preRef}>
        {code && html !== null
          ? <code className={`${code.props.className ?? ""} hljs`.trim()} dangerouslySetInnerHTML={{ __html: html }} />
          : children}
      </pre>
      {collapsible ? (
        <button ref={toggleRef} className="markdownCodeToggle" type="button" aria-expanded={expanded} aria-controls={preId} onClick={toggle}>
          {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
          {expanded ? "收起" : `展开全部（${lineCount} 行）`}
        </button>
      ) : null}
    </div>
  );
}
