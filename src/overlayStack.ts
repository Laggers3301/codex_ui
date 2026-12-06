import { useEffect, useRef } from "react";

/**
 * Desktop overlay stack. Every open popover/menu registers here; Escape closes
 * only the top-most entry and is consumed in the document capture phase, so it
 * never reaches the window-level "stop the running turn" shortcut.
 *
 * Modal dialogs that install their own window-capture Escape handler (confirm,
 * user management, diagnostics) still run first: window capture precedes
 * document capture, which is the right order for a modal above a popover.
 */
type Entry = { dismiss: () => void };
const entries: Entry[] = [];
let listening = false;

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
  const top = entries.at(-1);
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  top.dismiss();
}

export function pushOverlay(dismiss: () => void): () => void {
  const entry: Entry = { dismiss };
  entries.push(entry);
  if (!listening && typeof document !== "undefined") {
    document.addEventListener("keydown", onKeyDown, true);
    listening = true;
  }
  return () => {
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
    if (!entries.length && listening) {
      document.removeEventListener("keydown", onKeyDown, true);
      listening = false;
    }
  };
}

export function openOverlayCount(): number {
  return entries.length;
}

/** Overlays that are not React state of the shell: modal dialogs and the legacy "+" menu in index.html. */
const domOverlays = 'dialog[open],[aria-modal="true"]:not([aria-hidden="true"]),#v2PlusMenu:not([hidden])';

/** True while any popover, menu or modal is open; global shortcuts must stand back then. */
export function hasOpenOverlay(root: ParentNode | null = typeof document === "undefined" ? null : document): boolean {
  return entries.length > 0 || Boolean(root?.querySelector(domOverlays));
}

/** Register an open popover; Escape dismisses it (top-most first). */
export function useOverlayEscape(present: boolean, dismiss: () => void) {
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  useEffect(() => present ? pushOverlay(() => dismissRef.current()) : undefined, [present]);
}

/**
 * Dismiss on a pointer press outside `selector` (the popover and its trigger).
 * Capture phase: a press that also opens something else still closes this first.
 */
export function useOutsidePointerDismiss(active: boolean, selector: string, dismiss: () => void) {
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  useEffect(() => {
    if (!active) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(selector)) return;
      dismissRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [active, selector]);
}
