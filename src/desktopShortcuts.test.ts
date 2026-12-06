// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { isEditableTarget, matchDesktopShortcut, shouldTypeIntoComposer } from "./desktopShortcuts";

afterEach(() => { document.body.innerHTML = ""; });
const key = (init: KeyboardEventInit & { keyCode?: number }) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: init.keyCode });
  return event;
};

describe("desktop shortcuts", () => {
  it("maps the documented chords and ignores IME composition", () => {
    expect(matchDesktopShortcut(key({ key: "k", ctrlKey: true }))).toBe("search");
    expect(matchDesktopShortcut(key({ key: "K", metaKey: true }))).toBe("search");
    expect(matchDesktopShortcut(key({ key: "O", ctrlKey: true, shiftKey: true }))).toBe("newThread");
    expect(matchDesktopShortcut(key({ key: "S", ctrlKey: true, shiftKey: true }))).toBe("toggleSidebar");
    expect(matchDesktopShortcut(key({ key: "C", ctrlKey: true, shiftKey: true }))).toBe("copyLastAnswer");
    expect(matchDesktopShortcut(key({ key: "/", ctrlKey: true }))).toBe("help");
    expect(matchDesktopShortcut(key({ key: "f", ctrlKey: true }))).toBe("findInThread");
    expect(matchDesktopShortcut(key({ key: "Escape", shiftKey: true }))).toBe("focusComposer");
    expect(matchDesktopShortcut(key({ key: "Escape" }))).toBeNull();
    expect(matchDesktopShortcut(key({ key: "k", ctrlKey: true, isComposing: true }))).toBeNull();
    expect(matchDesktopShortcut(key({ key: "k", ctrlKey: true, altKey: true }))).toBeNull();
    expect(matchDesktopShortcut(key({ key: "b", ctrlKey: true, shiftKey: true }))).toBeNull();
  });

  it("types into the composer only from non-editable places, with printable keys", () => {
    document.body.innerHTML = '<div class="messages"><button id="b">x</button></div><input id="i"><div contenteditable="true" id="c"></div><aside class="rightWorkspace"><div id="r" tabindex="0"></div></aside>';
    const fire = (id: string, init: KeyboardEventInit & { keyCode?: number }) => {
      let result = false;
      const target = id === "body" ? document.body : document.getElementById(id)!;
      const listener = (event: KeyboardEvent) => { result = shouldTypeIntoComposer(event); };
      window.addEventListener("keydown", listener);
      target.dispatchEvent(key(init));
      window.removeEventListener("keydown", listener);
      return result;
    };
    expect(fire("body", { key: "a" })).toBe(true);
    expect(fire("b", { key: "好" })).toBe(true);
    expect(fire("body", { key: " " })).toBe(false);
    expect(fire("body", { key: "Enter" })).toBe(false);
    expect(fire("body", { key: "a", ctrlKey: true })).toBe(false);
    expect(fire("body", { key: "Process", keyCode: 229 })).toBe(false);
    expect(fire("body", { key: "a", isComposing: true })).toBe(false);
    expect(fire("i", { key: "a" })).toBe(false);
    expect(fire("c", { key: "a" })).toBe(false);
    expect(fire("r", { key: "a" })).toBe(false);
    expect(isEditableTarget(document.getElementById("b"))).toBe(false);
  });
});
