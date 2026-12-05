/** Every build references a new content-hashed entry from index.html (/assets/index-<hash>.js). */

export const NEW_VERSION_CHECK_INTERVAL_MS = 5 * 60_000;

function entryPath(src: string): string {
  return src.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").split(/[?#]/)[0];
}

/** The built entry module referenced by an index.html document, or null (dev server, login page, error page). */
export function entryScriptFromHtml(html: string): string | null {
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\btype\s*=\s*["']?module["']?/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src && /\/assets\/[^/]+\.js$/i.test(entryPath(src))) return entryPath(src);
  }
  return null;
}

/** The entry module this page was loaded from. */
export function currentEntryScript(doc: Pick<Document, "querySelectorAll">): string | null {
  for (const script of Array.from(doc.querySelectorAll<HTMLScriptElement>('script[type="module"][src]'))) {
    const src = script.getAttribute("src") ?? "";
    if (/\/assets\/[^/]+\.js$/i.test(entryPath(src))) return entryPath(src);
  }
  return null;
}

export async function fetchLatestIndexHtml(): Promise<string | null> {
  const response = await fetch("/index.html", { cache: "no-cache", credentials: "same-origin", headers: { "Cache-Control": "no-cache" } });
  if (!response.ok || !(response.headers.get("content-type") ?? "").includes("text/html")) return null;
  return response.text();
}

/**
 * Re-reads index.html every `intervalMs` while the page is visible (never while
 * hidden; on becoming visible again an overdue check runs at once) and reports
 * the first entry that differs from `currentEntry`. Returns a stop function.
 */
export function watchForNewVersion(options: {
  currentEntry: string;
  onNewVersion(entry: string): void;
  fetchIndex?: () => Promise<string | null>;
  intervalMs?: number;
  doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  now?: () => number;
}): () => void {
  const doc = options.doc ?? document;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? NEW_VERSION_CHECK_INTERVAL_MS;
  const fetchIndex = options.fetchIndex ?? fetchLatestIndexHtml;
  const baseline = entryPath(options.currentEntry);
  let lastCheckAt = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let checking = false;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    clear();
    if (stopped || checking || doc.visibilityState === "hidden") return;
    timer = setTimeout(() => void check(), Math.max(0, lastCheckAt + intervalMs - now()));
  };
  const stop = () => {
    stopped = true;
    clear();
    doc.removeEventListener("visibilitychange", schedule);
  };
  const check = async () => {
    timer = undefined;
    if (stopped || doc.visibilityState === "hidden") return;
    checking = true;
    lastCheckAt = now();
    let latest: string | null = null;
    try {
      const html = await fetchIndex();
      latest = html ? entryScriptFromHtml(html) : null;
    } catch {
      latest = null;
    } finally {
      checking = false;
    }
    if (stopped) return;
    if (latest && latest !== baseline) {
      stop();
      options.onNewVersion(latest);
      return;
    }
    schedule();
  };
  doc.addEventListener("visibilitychange", schedule);
  schedule();
  return stop;
}
