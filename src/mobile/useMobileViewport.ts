import { useLayoutEffect } from "react";

/** Geometry belongs to the phone shell, never to every transcript descendant.
 * The document itself must never stay scrolled: iOS may scroll it to reveal a
 * caret or during a rubber-band pull, which left the fixed shell displaced. */
export function useMobileViewport(shell: HTMLElement | null, enabled: boolean) {
  useLayoutEffect(() => {
    if (!shell || !enabled) return;
    const standalone = window.matchMedia?.("(display-mode: standalone)").matches
      || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const documentRoot = document.documentElement;
    documentRoot.toggleAttribute("data-mobile-standalone", standalone);
    let restingHeight: number | undefined;
    let windowWidth = window.innerWidth;
    let frame = 0;
    const timers = new Set<number>();
    const sync = () => {
      frame = 0;
      const viewport = window.visualViewport;
      if (scrollX !== 0 || scrollY !== 0) window.scrollTo(0, 0);
      const layoutHeight = (standalone && shell.clientHeight) || window.innerHeight;
      const visibleHeight = Math.round(viewport?.height ?? layoutHeight);
      let bottom = Math.max(0, layoutHeight - visibleHeight);
      if (standalone) {
        if (windowWidth !== window.innerWidth) {
          windowWidth = window.innerWidth;
          restingHeight = undefined;
        }
        // A Home Screen app has no browser toolbar. Its idle visual viewport can
        // still be shorter than the full app, so measure keyboard shrinkage
        // from the idle baseline rather than treating the whole gap as chrome.
        const editing = document.activeElement?.matches(
          'textarea:not([readonly]), input:not([readonly]), [contenteditable="true"], [contenteditable="plaintext-only"]'
        );
        const normalScale = (viewport?.scale ?? 1) === 1;
        if (!editing && normalScale) restingHeight = visibleHeight;
        const keyboard = Boolean(editing && normalScale && visibleHeight < (restingHeight ?? layoutHeight) - 1);
        const visibleBottom = Math.round(visibleHeight + Math.max(0, viewport?.offsetTop ?? 0));
        bottom = keyboard ? Math.max(0, layoutHeight - visibleBottom) : 0;
        shell.toggleAttribute("data-mobile-keyboard", bottom > 0);
        const sheetInset = `${bottom}px`;
        if (documentRoot.style.getPropertyValue("--mobile-standalone-keyboard") !== sheetInset) {
          documentRoot.style.setProperty("--mobile-standalone-keyboard", sheetInset);
        }
      }
      for (const [key, value] of [["--mobile-ui-height", `${layoutHeight}px`], ["--mobile-ui-top", "0px"], ["--mobile-ui-bottom", `${bottom}px`]]) {
        if (shell.style.getPropertyValue(key) !== value) shell.style.setProperty(key, value);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    // Keyboard show/hide animations do not always end with a viewport event.
    const settle = () => { schedule(); for (const delay of [120, 360, 700]) { const id = window.setTimeout(() => { timers.delete(id); schedule(); }, delay); timers.add(id); } };
    sync();
    window.visualViewport?.addEventListener("resize", schedule); window.visualViewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule); window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("focusin", settle); window.addEventListener("focusout", settle); window.addEventListener("pageshow", settle);
    return () => {
      cancelAnimationFrame(frame); for (const id of timers) window.clearTimeout(id);
      window.visualViewport?.removeEventListener("resize", schedule); window.visualViewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule); window.removeEventListener("scroll", schedule);
      window.removeEventListener("focusin", settle); window.removeEventListener("focusout", settle); window.removeEventListener("pageshow", settle);
      documentRoot.removeAttribute("data-mobile-standalone");
      documentRoot.style.removeProperty("--mobile-standalone-keyboard");
      shell.removeAttribute("data-mobile-keyboard");
      shell.style.removeProperty("--mobile-ui-height"); shell.style.removeProperty("--mobile-ui-top"); shell.style.removeProperty("--mobile-ui-bottom");
    };
  }, [shell, enabled]);
}
