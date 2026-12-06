import remend from "remend";

// remend closes Markdown delimiters that are still open in a streaming answer.
// It skips code but not URLs, so a link such as https://m.tb.cn/...Ew~~/ looked
// like an unclosed strikethrough and "~~" was appended to the paragraph (and a
// lone "~" in a URL was escaped). Complete link destinations and bare URLs are
// set aside before remend runs and restored afterwards; only the destination is
// hidden, so remend still sees "[text](...)" as a complete link. A destination
// that is still being streamed (no closing parenthesis yet) is left to remend's
// own incomplete-link handling.
const urlPattern = /(\]\()([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(\))|https?:\/\/[^\s<>()[\]]+/g;
const placeholderStart = "";
const placeholderEnd = "";
const placeholderPattern = /(\d+)/g;

export function remendStreamingMarkdown(markdown: string): string {
  if (markdown.includes(placeholderStart)) return remend(markdown, { linkMode: "text-only" });
  const saved: string[] = [];
  const hide = (text: string) => {
    saved.push(text);
    return `${placeholderStart}${saved.length - 1}${placeholderEnd}`;
  };
  const masked = markdown.replace(urlPattern, (match, open?: string, destination?: string, close?: string) =>
    open !== undefined ? `${open}${destination ? hide(destination) : ""}${close}` : hide(match));
  if (!saved.length) return remend(markdown, { linkMode: "text-only" });
  return remend(masked, { linkMode: "text-only" }).replace(placeholderPattern, (_, index: string) => saved[Number(index)] ?? "");
}
