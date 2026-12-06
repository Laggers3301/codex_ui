import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Globe } from "lucide-react";
import { readThreadCitations, type CitationSource } from "./api";

/**
 * Source chips for web citations. citationMarkdown() turns the model's cite
 * tokens into `[](#codex-cite:<refs>)` links; the Markdown link renderer hands
 * those to <CitationChip>, which resolves refs through the thread's rollout
 * (GET /api/threads/:id/citations) and shows the site, linking to the page.
 */

type Scope = { threadId: string | null; projectId?: string; itemId?: string };
const CitationScopeContext = createContext<Scope>({ threadId: null });

/** Nested scopes inherit what they do not set (the item scope adds itemId). */
export function CitationScope({ threadId, projectId, itemId, children }: { threadId?: string | null; projectId?: string; itemId?: string; children: ReactNode }) {
  const parent = useContext(CitationScopeContext);
  const resolvedThread = threadId === undefined ? parent.threadId : threadId;
  const resolvedProject = projectId ?? parent.projectId;
  const resolvedItem = itemId ?? parent.itemId;
  const value = useMemo(() => ({ threadId: resolvedThread, projectId: resolvedProject, itemId: resolvedItem }), [resolvedThread, resolvedProject, resolvedItem]);
  return <CitationScopeContext.Provider value={value}>{children}</CitationScopeContext.Provider>;
}

type Entry = { status: "loading" } | { status: "found"; source: CitationSource } | { status: "missing"; at: number };
const entries = new Map<string, Entry>();
const queued = new Map<string, { scope: Scope; refs: Set<string> }>();
const listeners = new Set<() => void>();
let version = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
// A live answer can cite a page whose record is flushed a moment later.
const missingRetryMs = 15_000;

const scopeKey = (scope: Scope) => `${scope.threadId}\u0000${scope.itemId ?? ""}`;
const entryKey = (scope: Scope, ref: string) => `${scopeKey(scope)}\u0000${ref}`;
function notify() { version += 1; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

function want(scope: Scope, refs: string[]) {
  if (!scope.threadId || !refs.length) return;
  const now = Date.now();
  let added = false;
  for (const ref of refs) {
    const key = entryKey(scope, ref), current = entries.get(key);
    if (current && (current.status !== "missing" || now - current.at < missingRetryMs)) continue;
    entries.set(key, { status: "loading" });
    const batchKey = `${scopeKey(scope)}\u0000${scope.projectId ?? ""}`;
    const batch = queued.get(batchKey) ?? { scope, refs: new Set<string>() };
    batch.refs.add(ref);
    queued.set(batchKey, batch);
    added = true;
  }
  if (!added) return;
  notify();
  flushTimer ??= setTimeout(() => void flush(), 40);
}

async function flush() {
  flushTimer = null;
  const batches = [...queued.values()];
  queued.clear();
  await Promise.all(batches.map(async ({ scope, refs }) => {
    const list = [...refs];
    for (let index = 0; index < list.length; index += 64) {
      const part = list.slice(index, index + 64);
      let data: Record<string, CitationSource> = {};
      try { data = (await readThreadCitations(scope.threadId!, part, { itemId: scope.itemId, projectId: scope.projectId })).data ?? {}; } catch { /* shown as an unresolved chip */ }
      for (const ref of part) {
        const source = data[ref];
        entries.set(entryKey(scope, ref), source ? { status: "found", source } : { status: "missing", at: Date.now() });
      }
    }
  }));
  notify();
}

/** Test hook: forget every resolved citation. */
export function resetCitationCacheForTests() { entries.clear(); queued.clear(); if (flushTimer) clearTimeout(flushTimer); flushTimer = null; notify(); }

function siteLabel(source: CitationSource): string {
  let host = source.domain;
  if (!host) { try { host = new URL(source.url).hostname; } catch { host = source.url; } }
  return host.replace(/^www\./i, "");
}

function hostOf(source: CitationSource): string {
  try { return new URL(source.url).hostname.replace(/^www\./i, ""); } catch { return source.domain; }
}

// Sites without an icon fall back to a globe once and are not asked for again.
const missingIcons = new Set<string>();
function SiteIcon({ source }: { source: CitationSource }) {
  const host = hostOf(source);
  const [failed, setFailed] = useState(() => !host || missingIcons.has(host));
  if (failed) return <Globe className="citationFavicon citationFaviconFallback" size={12} strokeWidth={2} aria-hidden="true" />;
  return <img className="citationFavicon" src={`/api/favicons/${encodeURIComponent(host)}`} alt="" aria-hidden="true" width={14} height={14} loading="lazy" decoding="async"
    onError={() => { missingIcons.add(host); setFailed(true); }} />;
}

export function CitationChip({ spec }: { spec: string }) {
  const scope = useContext(CitationScopeContext);
  const isFile = spec.startsWith("file~");
  const refs = useMemo(() => (isFile ? spec.slice(5) : spec).split(",").map(ref => ref.trim()).filter(Boolean), [spec, isFile]);
  useSyncExternalStore(subscribe, () => version);
  const refsKey = refs.join(",");
  useEffect(() => { if (!isFile) want(scope, refs); }, [scope, refsKey, isFile]); // eslint-disable-line react-hooks/exhaustive-deps
  // The source list is portaled with fixed coordinates: inside the transcript it
  // was clipped by the message column's overflow near the right edge.
  const [popover, setPopover] = useState<{ style: CSSProperties; placement: "below" | "above" } | null>(null);
  // Like the other floating menus, the list stays mounted for a short exit motion.
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const open = popover !== null;
  const groupRef = useRef<HTMLSpanElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const closePopover = useRef(() => {});
  closePopover.current = () => {
    if (!popover || closing) return;
    setClosing(true);
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    closeTimer.current = setTimeout(() => { closeTimer.current = null; setPopover(null); setClosing(false); }, reduced ? 0 : 200);
  };
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      const target = event.target as Node | null;
      if (event.type === "pointerdown" && (groupRef.current?.contains(target) || popoverRef.current?.contains(target))) return;
      if (event.type === "scroll" && popoverRef.current?.contains(target)) return;
      closePopover.current();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") closePopover.current(); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const toggle = () => {
    if (open && !closing) { closePopover.current(); return; }
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    setClosing(false);
    const rect = moreRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(416, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const below = window.innerHeight - rect.bottom > 220 || rect.top < 220;
    setPopover(below
      ? { placement: "below", style: { left, top: rect.bottom + 6, maxWidth: width } }
      : { placement: "above", style: { left, bottom: window.innerHeight - rect.top + 6, maxWidth: width } });
  };

  if (isFile) return <span className="citationChip citationFile" title={`引用了上传的文件（${refs.join("、")}）`}>文件</span>;
  const states = refs.map(ref => entries.get(entryKey(scope, ref)));
  const seen = new Set<string>();
  const sources = states.flatMap(state => state?.status === "found" && !seen.has(state.source.url) && seen.add(state.source.url) ? [state.source] : []);
  if (!sources.length) {
    const loading = states.some(state => !state || state.status === "loading");
    return <span className={`citationChip ${loading ? "citationLoading" : "citationMissing"}`} title={loading ? "正在读取来源" : `来源记录不可用（${refs.join("、")}）`}>来源</span>;
  }
  const [first, ...rest] = sources;
  const describe = (source: CitationSource) => `${source.title || siteLabel(source)}\n${source.url}`;
  return (
    <span className="citationGroup" ref={groupRef}>
      <a className="citationChip" href={first.url} target="_blank" rel="noopener noreferrer" title={describe(first)}><SiteIcon source={first} /><span className="citationLabel">{siteLabel(first)}</span></a>
      {rest.length ? (
        <button ref={moreRef} type="button" className="citationChip citationMore" aria-expanded={open} aria-label={`另外 ${rest.length} 个来源`} onClick={toggle}>+{rest.length}</button>
      ) : null}
      {popover ? createPortal(
        <span ref={popoverRef} className={`citationPopover${closing ? " closing" : ""}`} data-placement={popover.placement} role="menu" style={popover.style}>
          {sources.map(source => (
            <a key={source.url} role="menuitem" href={source.url} target="_blank" rel="noopener noreferrer" title={source.url} onClick={() => closePopover.current()}>
              <span className="citationPopoverSite"><SiteIcon source={source} />{siteLabel(source)}</span>
              <span className="citationPopoverTitle">{source.title || source.url}</span>
            </a>
          ))}
        </span>,
        document.body
      ) : null}
    </span>
  );
}
