import { useOverlayEscape } from "./overlayStack";

/** A visible popover owns Escape, including its exit-animation interval.
 * Escape is consumed in the document capture phase, before the transcript's
 * window-level stop-turn shortcut; with several open, only the newest closes. */
export function usePopoverEscape(present: boolean, dismiss: () => void) {
  useOverlayEscape(present, dismiss);
}
