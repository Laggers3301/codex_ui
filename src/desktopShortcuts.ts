import { useEffect, useRef } from "react";
import { hasOpenOverlay } from "./overlayStack";

export type DesktopShortcutAction = "search" | "newThread" | "toggleSidebar" | "focusComposer" | "copyLastAnswer" | "help" | "findInThread";

const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
const mod = mac ? "⌘" : "Ctrl";

/** One list drives the key handler, the help dialog and `aria-keyshortcuts`. */
export const desktopShortcuts: ReadonlyArray<{ action: DesktopShortcutAction; label: string; keys: string[]; aria: string }> = [
  { action: "search", label: "搜索会话和消息", keys: [mod, "K"], aria: "Control+K Meta+K" },
  { action: "newThread", label: "新建对话", keys: [mod, "Shift", "O"], aria: "Control+Shift+O Meta+Shift+O" },
  { action: "toggleSidebar", label: "展开或收起侧栏", keys: [mod, "Shift", "S"], aria: "Control+Shift+S Meta+Shift+S" },
  { action: "focusComposer", label: "聚焦输入框", keys: ["Shift", "Esc"], aria: "Shift+Escape" },
  { action: "copyLastAnswer", label: "复制最后一条回答", keys: [mod, "Shift", "C"], aria: "Control+Shift+C Meta+Shift+C" },
  { action: "findInThread", label: "搜索本会话（再按一次使用浏览器查找）", keys: [mod, "F"], aria: "Control+F Meta+F" },
  { action: "help", label: "快捷键说明", keys: [mod, "/"], aria: "Control+/ Meta+/" },
];
export const shortcutAria = (action: DesktopShortcutAction) => desktopShortcuts.find(entry => entry.action === action)?.aria;
export const shortcutHint = (action: DesktopShortcutAction) => desktopShortcuts.find(entry => entry.action === action)?.keys.join("+") ?? "";

export function matchDesktopShortcut(event: KeyboardEvent): DesktopShortcutAction | null {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.repeat) return null;
  const command = event.ctrlKey || event.metaKey;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (!command) return event.shiftKey && key === "Escape" ? "focusComposer" : null;
  if (event.ctrlKey && event.metaKey) return null;
  if (!event.shiftKey && key === "k") return "search";
  if (!event.shiftKey && key === "f") return "findInThread";
  if (!event.shiftKey && (key === "/" || event.code === "Slash")) return "help";
  if (event.shiftKey && key === "o") return "newThread";
  if (event.shiftKey && key === "s") return "toggleSidebar";
  if (event.shiftKey && key === "c") return "copyLastAnswer";
  return null;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("[contenteditable='true'],[contenteditable=''],[role='textbox']")) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !["button", "checkbox", "radio", "range", "submit", "reset", "file", "color", "image"].includes(target.type);
}

/** Areas that own their keyboard: the right workspace (browser, terminal…) and the writing workbench. */
const ownKeyboard = ".rightWorkspace,.writingWorkbench,.xterm,[data-own-keyboard]";

/** A printable key typed while nothing editable has focus should go to the composer. */
export function shouldTypeIntoComposer(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return false;
  // One printable character (Space would scroll or press buttons instead).
  if ([...event.key].length !== 1 || event.key === " ") return false;
  const target = event.target;
  if (isEditableTarget(target)) return false;
  if (target instanceof Element && target.closest(ownKeyboard)) return false;
  return true;
}

function composerInput(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".composerRichInput[contenteditable='true']");
}

/** Focus the composer synchronously (so the key being typed lands in it) with the caret at the end. */
export function focusComposerInput(): boolean {
  const input = composerInput();
  if (!input) return false;
  input.focus({ preventScroll: true });
  type TiptapHandle = { isDestroyed?: boolean; state?: { doc: { content: { size: number } } }; commands?: { setTextSelection?: (position: number) => boolean } };
  const editor = (input as HTMLElement & { editor?: TiptapHandle }).editor;
  if (editor && !editor.isDestroyed && editor.state && editor.commands?.setTextSelection) {
    editor.commands.setTextSelection(editor.state.doc.content.size);
  } else {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return true;
}

/** Wait one frame (the conversation has just been swapped) and focus the composer. */
export function focusComposerSoon() {
  if (window.matchMedia("(max-width: 720px), (pointer: coarse)").matches) return;
  window.requestAnimationFrame(() => {
    const active = document.activeElement;
    if (hasOpenOverlay() || (active instanceof Element && active !== document.body && isEditableTarget(active))) return;
    focusComposerInput();
  });
}

/**
 * Desktop keyboard shortcuts in one place. Handlers come from the latest render.
 * Stands back for IME composition, events another handler already consumed
 * (e.g. tiptap's own Mod-Shift-S), and while a popover or modal is open.
 */
export function useDesktopShortcuts(enabled: boolean, handlers: Record<DesktopShortcutAction, (event: KeyboardEvent) => boolean | void>) {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const action = matchDesktopShortcut(event);
      if (action) {
        // Ctrl+F inside an open dialog or another field stays the browser's find.
        if (hasOpenOverlay()) return;
        if (handlersRef.current[action](event) !== false) event.preventDefault();
        return;
      }
      if (!shouldTypeIntoComposer(event) || hasOpenOverlay()) return;
      // Do not prevent default: the browser inserts the character into the newly focused editor.
      focusComposerInput();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
