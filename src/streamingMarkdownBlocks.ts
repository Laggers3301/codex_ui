import { Lexer } from "marked";

/**
 * A streaming answer only grows at its end. Once the Markdown lexer has started a later top-level block, the
 * blocks before it are final, so their rendered React/KaTeX output can be reused instead of re-parsing the
 * whole answer on every tick (which made long answers O(n^2) and caused long tasks on phones).
 */
export interface StreamingMarkdownBlocks {
  /** Finished chunks. Each string never changes again while the stream only appends. */
  stable: string[];
  /** Number of source characters covered by `stable`. */
  stableLength: number;
  /** The still-growing Markdown after the last finished chunk. */
  tail: string;
}

/** Short answers keep the original single-pass rendering. */
export const STREAM_SPLIT_MIN_LENGTH = 2_000;
/** Group finished top-level tokens into chunks of about this size: few components, bounded tail re-parse. */
const STREAM_CHUNK_TARGET = 1_500;
const emptyBlocks: StreamingMarkdownBlocks = { stable: [], stableLength: 0, tail: "" };

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/** Never cut through constructs that marked does not model (display math) or that may span blank lines. */
function safeChunk(chunk: string): boolean {
  return count(chunk, /\$\$/g) % 2 === 0
    && count(chunk, /\\\[/g) === count(chunk, /\\\]/g)
    && count(chunk, /^ {0,3}(?:```|~~~)/gm) % 2 === 0
    && count(chunk, /<details\b/gi) === count(chunk, /<\/details>/gi);
}

export function splitStreamingMarkdown(text: string, previous: StreamingMarkdownBlocks = emptyBlocks): StreamingMarkdownBlocks {
  if (text.length < STREAM_SPLIT_MIN_LENGTH || text.includes("\r")) return { stable: [], stableLength: 0, tail: text };
  // Reuse the finished chunks (same string instances, so memoized renderers hit) while the text only appends.
  const reuse = previous.stableLength > 0 && previous.stableLength <= text.length && text.startsWith(previous.stable.join(""));
  const stable = reuse ? [...previous.stable] : [];
  const base = reuse ? previous.stableLength : 0;
  const rest = text.slice(base);
  let tokens: Array<{ type: string; raw: string }>;
  try {
    // Block tokens only: inline tokenization is queued by marked and never run here.
    tokens = new Lexer({ gfm: true }).blockTokens(rest, []);
  } catch {
    return { stable, stableLength: base, tail: rest };
  }
  let last = tokens.length - 1;
  while (last >= 0 && tokens[last].type === "space") last--;
  let offset = 0;
  let chunkStart = 0;
  // The last non-space token may still change (a list gains items, a paragraph becomes a setext heading ...).
  for (let index = 0; index < last; index++) {
    const raw = tokens[index].raw;
    if (!rest.startsWith(raw, offset)) break;
    offset += raw.length;
    if (offset - chunkStart >= STREAM_CHUNK_TARGET) {
      const chunk = rest.slice(chunkStart, offset);
      if (safeChunk(chunk)) {
        stable.push(chunk);
        chunkStart = offset;
      }
    }
  }
  return { stable, stableLength: base + chunkStart, tail: rest.slice(chunkStart) };
}
