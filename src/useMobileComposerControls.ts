import { useLayoutEffect } from "react";

/** What used to be `:has()` arguments of the idle phone capsule rules in composerLiquidGlass.css. */
export const COMPOSER_OVERLAY_OPEN = ".polishedSelect.open,.groupedModelMenu,.polishedSelectMenu,.v2PlusMenu,.threadStatusPopover,.codexApprovalRequests,.editingPromptNotice";
export const COMPOSER_FOLDED_EXTRAS = ".queuedSubmissionStrip,.threadActivityStrip,.uploadedFileList,.selectedSkillChip,.v2PlanActiveChip";

/** The former `:has(.composerRichInput:focus-within, .composerTools :focus-visible,
 * .composerThreadActivity :focus-visible, .queuedSubmissionStrip :focus-visible, .queuedEditInput:focus)`. */
function focusInside(element: HTMLElement): boolean {
  const active = element.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || !element.contains(active)) return false;
  if (active.closest(".composerRichInput") || active.matches(".queuedEditInput")) return true;
  if (!active.closest(".composerTools,.composerThreadActivity,.queuedSubmissionStrip")) return false;
  try { return active.matches(":focus-visible"); } catch { return true; } // engines without :focus-visible
}

/**
 * Mirror the composer facts that decide whether the idle phone capsule folds as
 * data attributes. As `:not(:has(…))` on `.conversation>.composer`, these made
 * Chromium invalidate the style of the whole conversation on every DOM insertion
 * — even with no element matching the rule (the default phone UI has no
 * `.composer`). While an answer streamed into a long conversation, that was a
 * ~110 ms style recalc of ~2,900 elements about every 200 ms on a 4x throttled
 * phone. Attribute selectors keep the same folding without that cost.
 */
export function mirrorComposerFoldState(element: HTMLElement): () => void {
  const set = (key: "mobileFocusInside" | "mobileOverlayOpen" | "mobileFoldedExtras", on: boolean) => {
    if (on && element.dataset[key] !== "true") element.dataset[key] = "true";
    else if (!on && key in element.dataset) delete element.dataset[key];
  };
  let stopped = false;
  const sync = () => {
    if (stopped) return;
    set("mobileFocusInside", focusInside(element));
    set("mobileOverlayOpen", element.querySelector(COMPOSER_OVERLAY_OPEN) !== null);
    set("mobileFoldedExtras", element.querySelector(COMPOSER_FOLDED_EXTRAS) !== null);
  };
  // Focus changes (blur/focus are captured because neither bubbles) are read
  // once the focus move has finished, and observer callbacks also run as
  // microtasks: both settle before the next frame is styled, so the attributes
  // are current whenever the browser paints.
  const syncSoon = () => queueMicrotask(sync);
  const observer = new MutationObserver(sync);
  observer.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
  element.addEventListener("focus", syncSoon, true);
  element.addEventListener("blur", syncSoon, true);
  element.addEventListener("keydown", syncSoon, true); // :focus-visible can start matching on a key press
  sync();
  return () => {
    stopped = true;
    observer.disconnect();
    element.removeEventListener("focus", syncSoon, true);
    element.removeEventListener("blur", syncSoon, true);
    element.removeEventListener("keydown", syncSoon, true);
    delete element.dataset.mobileFocusInside; delete element.dataset.mobileOverlayOpen; delete element.dataset.mobileFoldedExtras;
  };
}

/** Keep a touch target mounted while iOS dismisses the editor's keyboard.
 * Native iOS buttons need not take focus, so :focus-within alone is unsafe. */
export function useMobileComposerControls(element: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => { clearTimeout(timer); delete element.dataset.mobileControlInteraction; };
    const begin = (event: PointerEvent) => {
      if (!matchMedia("(max-width: 720px)").matches || !(event.target instanceof Element)
          || !event.target.closest("button")) return;
      // Keep an already expanded editor open across blur, but never expand
      // the idle capsule on pointerdown: that would move the pressed target
      // before click/pointerup (especially fragile for touch on WebKit).
      if (element.getBoundingClientRect().height <= 60
          && !element.querySelector(".composerRichInput:focus-within")) return;
      clearTimeout(timer);
      element.dataset.mobileControlInteraction = "true";
      timer = setTimeout(release, 1600); // Interrupted gestures cannot pin it forever.
    };
    const finish = () => {
      if (!element.hasAttribute("data-mobile-control-interaction")) return;
      clearTimeout(timer); timer = setTimeout(release, 350);
    };
    const keepDetails = (event: MouseEvent) => {
      if (!matchMedia("(max-width: 720px)").matches || !(event.target instanceof Element)
          || !event.target.closest(".composerThreadActivity button,.queuedSubmissionStrip button")
          || element.getBoundingClientRect().height <= 60) return;
      // Reading/toggling inline task details must not collapse them when the
      // keyboard blurs. An actual outside interaction dismisses this latch.
      element.dataset.mobileDetailOpen = "true";
    };
    const focusEditor = (event: MouseEvent) => {
      if (!matchMedia("(max-width: 720px)").matches || !(event.target instanceof Element)
          || event.target.closest("button,a,input,textarea,select,[role='button']")) return;
      const textArea = event.target.closest(".composerRichEditor");
      const capsulePadding = (event.target === element || event.target.matches(".composerBody"))
        && element.getBoundingClientRect().height <= 60;
      if (!textArea && !capsulePadding) return;
      const editor = element.querySelector<HTMLElement>(".composerRichInput[contenteditable='true']");
      // Focus in the trusted click itself, not after React, a timer or RAF:
      // WebKit's keyboard permission is tied to this user gesture. The text
      // wrapper/padding is not itself contenteditable, so a native tap there
      // previously only expanded the shell and needed another tap to type.
      if (editor && document.activeElement !== editor) editor.focus({ preventScroll: true });
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) delete element.dataset.mobileDetailOpen;
    };
    element.addEventListener("pointerdown", begin, true);
    element.addEventListener("click", keepDetails, true);
    element.addEventListener("click", focusEditor);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", release, true);
    const stopMirroring = mirrorComposerFoldState(element);
    return () => {
      stopMirroring();
      release(); element.removeEventListener("pointerdown", begin, true);
      delete element.dataset.mobileDetailOpen;
      element.removeEventListener("click", keepDetails, true);
      element.removeEventListener("click", focusEditor);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", release, true);
    };
  }, [element]);
}
