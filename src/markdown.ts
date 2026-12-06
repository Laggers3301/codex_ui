const fencedCodeStartPattern = /^ {0,3}(`{3,}|~{3,})/;

function isFenceClose(line: string, marker: "`" | "~", minimumLength: number): boolean {
  const match = line.match(/^ {0,3}(`+|~+)\s*$/);
  return Boolean(match && match[1][0] === marker && match[1].length >= minimumLength);
}

function isGfmTableHeader(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed !== "|";
}

function isGfmTableDelimiter(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;

  const withoutEdges = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = withoutEdges.split("|").map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function isLikelyGfmTableRow(line: string): boolean {
  if (!line.trim() || /^\s{4}/.test(line)) return false;

  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== "|") continue;
    let backslashCount = 0;
    for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) {
      backslashCount += 1;
    }
    if (backslashCount % 2 === 0) return true;
  }
  return false;
}

/**
 * Remove Codex interruption markers without destroying Markdown whitespace.
 * Blank lines are semantic boundaries for tables, lists, headings and code,
 * so filtering with trim()/Boolean() here would corrupt otherwise valid GFM.
 *
 * Everything else the model wrote is kept verbatim, including its private-use
 * citation tokens: the Markdown renderer turns them into source links
 * (citationMarkdown) and plain-text sinks drop them (stripCitationMarkers).
 * A former global "remove spaces before punctuation" pass also rewrote code
 * such as `a ? b : c`, so it now applies only where a token is removed.
 */
// Every message passes through stripInterruptArtifacts on each render; almost none
// carries an interruption marker, so skip the split/filter/join for those.
const interruptMarkerPattern = /turn_aborted|interrupted the previous turn|unified exec processes|tools\/commands were aborted/i;

export function stripInterruptArtifacts(text: string): string {
  if (!interruptMarkerPattern.test(text)) return text.trim();
  const withoutBlocks = text.replace(/<turn_aborted\b[^>]*>[\s\S]*?<\/turn_aborted>/gi, "");
  return withoutBlocks
    .split(/\r?\n/)
    .filter((line) => {
      const normalized = line.trim().toLowerCase();
      return (
        normalized !== "<turn_aborted>"
        && normalized !== "<turn_aborted/>"
        && normalized !== "<turn_aborted />"
        && normalized !== "the user interrupted the previous turn on purpose."
        && normalized !== "any running unified exec processes may still be running in the background."
        && normalized !== "if any tools/commands were aborted, they may have partially executed."
      );
    })
    .join("\n")
    .trim();
}

// Private-use tokens: U+E200 kind U+E202 body (parts separated by U+E202) U+E201.
const internalTokenPattern = /\uE200([a-z_]+)\uE202([^\uE201\n]*)\uE201/gi;
const citationRefPattern = /^[a-z]+\d+[a-z_]+\d+$/i;
const closingPunctuation = /^[,.;:!?，。；：！？、)\]）】」』]?$/;

/** Display text of a non-citation token (entity tokens carry a JSON array whose
 * second element is the name); anything unknown is dropped. */
function tokenPlainText(kind: string, body: string): string {
  if (kind.toLowerCase() !== "entity") return "";
  try {
    const value = JSON.parse(body) as unknown;
    if (Array.isArray(value) && typeof value[1] === "string") return value[1];
  } catch { /* not JSON */ }
  const parts = body.split("\uE202").map((part) => part.trim()).filter(Boolean);
  return parts.length > 1 ? parts[1] : "";
}

/** Plain text (clipboard, search snippets, notifications): drop citation tokens
 * and the space left in front of them before punctuation or a line end. */
export function stripCitationMarkers(text: string): string {
  if (!text.includes("\uE200")) return text;
  return text
    .split("\n")
    .map((line) => line
      .replace(/([ \t]*)\uE200([a-z_]+)\uE202([^\uE201\n]*)\uE201(?=([^\n]?))/gi, (_match, space: string, kind: string, body: string, next: string) => {
        const plain = tokenPlainText(kind, body);
        if (plain) return `${space}${plain}`;
        return closingPunctuation.test(next) ? "" : space;
      })
      .replace(/[ \t]*\uE200[^\uE201]*$/, "")
      .replace(/[\uE200-\uE202]/g, ""))
    .join("\n");
}

function escapeMarkdownText(value: string): string {
  return value.replace(/([\\`*_[\]<>#|])/g, "\\$1");
}

/** Turn citation tokens into `[](#codex-cite:<refs>)` links for the source-chip
 * renderer, outside fenced code. A token still streaming in is hidden. */
export function citationMarkdown(text: string): string {
  if (!text.includes("\uE200")) return text;
  let fence: string | null = null;
  return text.split("\n").map((line) => {
    const opener = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && /^\s{0,3}[`~]+\s*$/.test(line)) fence = null;
      return line;
    }
    if (opener) { fence = opener; return line; }
    return line
      .replace(internalTokenPattern, (_match, kind: string, body: string) => {
        const lower = kind.toLowerCase();
        if (lower === "cite" || lower === "filecite") {
          const refs = body.split("\uE202").map((part) => part.trim()).filter((part) => citationRefPattern.test(part));
          return refs.length ? `[](#codex-cite:${lower === "filecite" ? "file~" : ""}${refs.join(",")})` : "";
        }
        return escapeMarkdownText(tokenPlainText(lower, body));
      })
      .replace(/\uE200[^\uE201]*$/, "")
      .replace(/[\uE200-\uE202]/g, "");
  }).join("\n");
}

/** Inverse of one plain-text Markdown serialization, only for legacy math. */
export function decodeLegacyMathSource(text: string): string {
  return text.replace(/\\([\\`*{}\[\]()#+\-.!_>])/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function normalizeMathInText(text: string, recoverEscapedMath = false): string {
  if (recoverEscapedMath) text = text
    .replace(/(?<!\\)\\{3}\[([\s\S]+?)\\{3}\]/g, (_whole, latex: string) => `\\[${decodeLegacyMathSource(latex)}\\]`)
    .replace(/(?<!\\)\\{3}\(([^\n]+?)\\{3}\)/g, (_whole, latex: string) => `\\(${decodeLegacyMathSource(latex)}\\)`);
  return text
    .replace(/(?<!\\)\\\[([\s\S]*?)(?<!\\)\\\]/g, (whole, equation: string, offset: number, source: string) => {
      const content = equation.trim();
      if (!content) return whole;

      // The whitespace before an opening delimiter belongs to the surrounding
      // Markdown structure (most importantly, a list item). The replacement's
      // first line inherits it from `source`; repeat it on every following line
      // so remark-math cannot mistake prose after the formula for math content.
      const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
      const prefix = source.slice(lineStart, offset);
      const indentation = /^[ \t]*$/.test(prefix) ? prefix : "";
      const indentedContent = indentation
        ? content
          .split(/\r?\n/)
          .map((line) => indentation + (line.startsWith(indentation) ? line.slice(indentation.length) : line))
          .join("\n")
        : content;

      return `$$\n${indentedContent}\n${indentation}$$`;
    })
    .replace(/(?<!\\)\\\(([\s\S]*?)(?<!\\)\\\)/g, (whole, equation: string) => {
      const content = equation.trim();
      return content ? `$${content}$` : whole;
    });
}

function normalizeMathInProse(text: string, recoverEscapedMath = false): string {
  const codeSpanPattern = /(`+)([\s\S]*?)\1/g;
  let result = "";
  let cursor = 0;

  for (const match of text.matchAll(codeSpanPattern)) {
    const start = match.index ?? cursor;
    result += normalizeMathInText(text.slice(cursor, start), recoverEscapedMath);
    result += match[0];
    cursor = start + match[0].length;
  }

  return result + normalizeMathInText(text.slice(cursor), recoverEscapedMath);
}

/** Convert LaTeX delimiters that remark-math does not parse, without touching code. */
export function normalizeMathMarkdown(text: string, recoverEscapedMath = false): string {
  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const output: string[] = [];
  let prose = "";
  let fence: { character: "`" | "~"; length: number } | null = null;

  const flushProse = () => {
    if (prose) {
      output.push(normalizeMathInProse(prose, recoverEscapedMath));
      prose = "";
    }
  };

  for (const line of lines) {
    if (fence) {
      output.push(line);
      const closingFence = new RegExp(`^\\s*${fence.character}{${fence.length},}`);
      if (closingFence.test(line)) fence = null;
      continue;
    }

    const openingFence = line.match(/^\s*(`{3,}|~{3,})/);
    if (openingFence) {
      flushProse();
      const marker = openingFence[1];
      fence = { character: marker[0] as "`" | "~", length: marker.length };
      output.push(line);
      continue;
    }

    prose += line;
  }

  flushProse();
  return output.join("");
}

/**
 * GFM tables cannot interrupt a paragraph. Models occasionally emit a table
 * header directly after explanatory prose, which makes remark-gfm render the
 * whole block as plain text. Add the missing blank line only when the next two
 * top-level lines are unambiguously a table header and delimiter row.
 */
export function normalizeGfmTableBoundaries(markdown: string): string {
  const lines = markdown.split("\n");
  const normalized: string[] = [];
  let fence: { marker: "`" | "~"; length: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      normalized.push(line);
      if (isFenceClose(line, fence.marker, fence.length)) fence = null;
      continue;
    }

    const fenceStart = line.match(fencedCodeStartPattern);
    if (fenceStart) {
      const run = fenceStart[1];
      fence = { marker: run[0] as "`" | "~", length: run.length };
      normalized.push(line);
      continue;
    }

    const previousLine = normalized.at(-1);
    const delimiterLine = lines[index + 1];
    const isTopLevel = !/^\s{4}/.test(line);
    if (
      previousLine !== undefined
      && previousLine.trim() !== ""
      && delimiterLine !== undefined
      && isTopLevel
      && isGfmTableHeader(line)
      && isGfmTableDelimiter(delimiterLine)
    ) {
      normalized.push("");
    }

    normalized.push(line);
  }

  const withTableStarts = normalized.join("\n");
  const bounded: string[] = [];
  const boundedLines = withTableStarts.split("\n");
  fence = null;
  let insideTable = false;

  for (let index = 0; index < boundedLines.length; index += 1) {
    const line = boundedLines[index];

    if (fence) {
      bounded.push(line);
      if (isFenceClose(line, fence.marker, fence.length)) fence = null;
      continue;
    }

    const fenceStart = line.match(fencedCodeStartPattern);
    if (fenceStart) {
      if (insideTable) {
        bounded.push("");
        insideTable = false;
      }
      const run = fenceStart[1];
      fence = { marker: run[0] as "`" | "~", length: run.length };
      bounded.push(line);
      continue;
    }

    if (insideTable) {
      if (!line.trim()) {
        insideTable = false;
      } else if (!isLikelyGfmTableRow(line)) {
        bounded.push("");
        insideTable = false;
      }
    }

    bounded.push(line);

    if (
      !insideTable
      && !/^\s{4}/.test(line)
      && isGfmTableHeader(line)
      && boundedLines[index + 1] !== undefined
      && isGfmTableDelimiter(boundedLines[index + 1])
    ) {
      insideTable = true;
    }
  }

  return bounded.join("\n");
}
