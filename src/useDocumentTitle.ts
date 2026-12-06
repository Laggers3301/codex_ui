import { useEffect, useRef, useState } from "react";

export type TitleState = "idle" | "running" | "done";

export function documentTitle(name: string | null | undefined, state: TitleState): string {
  const base = `${name?.trim() || "新对话"} · Codex`;
  return state === "running" ? `● ${base}` : state === "done" ? `✓ ${base}` : base;
}

/**
 * Tab title: `<conversation> · Codex`, "● " while the open conversation runs and
 * "✓ " when it finished while the page was hidden, until the page is seen again.
 * `scope` is the conversation identity; switching conversations never inherits a mark.
 */
export function useDocumentTitle(name: string | null | undefined, running: boolean, scope: string) {
  const [done, setDone] = useState(false);
  const previous = useRef({ scope, running });
  useEffect(() => {
    const before = previous.current;
    previous.current = { scope, running };
    if (before.scope !== scope || running) { setDone(false); return; }
    if (before.running && document.visibilityState === "hidden") setDone(true);
  }, [scope, running]);
  useEffect(() => {
    if (!done) return;
    const seen = () => { if (document.visibilityState === "visible") setDone(false); };
    document.addEventListener("visibilitychange", seen);
    window.addEventListener("focus", seen);
    return () => { document.removeEventListener("visibilitychange", seen); window.removeEventListener("focus", seen); };
  }, [done]);
  useEffect(() => {
    document.title = documentTitle(name, running ? "running" : done ? "done" : "idle");
  }, [name, running, done]);
}
