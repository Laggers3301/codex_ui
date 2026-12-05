// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useConfirmDialog, type ConfirmOptions } from "./ConfirmDialog";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.useRealTimers(); });

async function mountAsker() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let ask!: (options: ConfirmOptions) => Promise<boolean>;
  function Asker() {
    const [confirm, element] = useConfirmDialog();
    ask = confirm;
    return <>{element as ReactNode}</>;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Asker />));
  return { ask: (options: ConfirmOptions) => ask(options), root };
}

const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent === label)!;

it("resolves true when confirmed and renders an accessible alert dialog", async () => {
  const { ask, root } = await mountAsker();
  let answer: Promise<boolean> | undefined;
  await act(async () => { answer = ask({ title: "撤回最后一轮？", message: "文件不会恢复。", confirmLabel: "撤回", danger: true }); });
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(dialog.textContent).toContain("文件不会恢复。");
  expect(document.activeElement?.textContent).toBe("取消");
  await act(async () => button("撤回").click());
  await expect(answer).resolves.toBe(true);
  await act(async () => root.unmount());
});

it("resolves false on cancel, Escape, or when a newer question replaces it", async () => {
  const { ask, root } = await mountAsker();
  let first: Promise<boolean> | undefined;
  let second: Promise<boolean> | undefined;
  await act(async () => { first = ask({ title: "一" }); });
  await act(async () => { second = ask({ title: "二" }); });
  await expect(first).resolves.toBe(false);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await expect(second).resolves.toBe(false);
  let third: Promise<boolean> | undefined;
  await act(async () => { third = ask({ title: "三" }); });
  await act(async () => button("取消").click());
  await expect(third).resolves.toBe(false);
  await act(async () => root.unmount());
});
