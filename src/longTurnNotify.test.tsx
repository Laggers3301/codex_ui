// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LongTurnNotifyHint, longTurnNotifySnoozeMs, longTurnNotifySuppressed, rememberLongTurnNotify, turnStartedAtMs } from "./longTurnNotify";

const notification = { permission: "default" as NotificationPermission };
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear()
  });
  notification.permission = "default";
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", { value: {}, configurable: true });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("long turn notification offer state", () => {
  it("reads the turn start in seconds or milliseconds, else when first seen", () => {
    expect(turnStartedAtMs("a", 1_800_000_000)).toBe(1_800_000_000_000);
    expect(turnStartedAtMs("a", 1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(turnStartedAtMs("fresh", null, 5_000)).toBe(5_000);
    expect(turnStartedAtMs("fresh", null, 9_000)).toBe(5_000);
  });

  it("stays away 7 days after closing, and for good after a refusal, per user", () => {
    rememberLongTurnNotify("alice", "dismissed", 1_000);
    expect(longTurnNotifySuppressed("alice", 1_000 + longTurnNotifySnoozeMs - 1)).toBe(true);
    expect(longTurnNotifySuppressed("alice", 1_000 + longTurnNotifySnoozeMs)).toBe(false);
    expect(longTurnNotifySuppressed("bob", 2_000)).toBe(false);
    rememberLongTurnNotify("bob", "declined", 2_000);
    expect(longTurnNotifySuppressed("bob", 2_000 + 10 * longTurnNotifySnoozeMs)).toBe(true);
  });
});

describe("LongTurnNotifyHint", () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

  const hint = (props: Partial<Parameters<typeof LongTurnNotifyHint>[0]> = {}) => createElement(LongTurnNotifyHint, {
    userId: "alice", turnId: "turn-1", startedAt: Date.now(), pushEnabled: false, ready: true, onEnable: async () => undefined, ...props
  });

  it("appears once the turn has run 3 minutes, not before and not with notifications on", () => {
    act(() => root.render(hint()));
    expect(host.textContent).toBe("");
    act(() => { vi.advanceTimersByTime(180_100); });
    expect(host.textContent).toContain("完成后通知我");
    act(() => root.render(hint({ pushEnabled: true })));
    expect(host.textContent).toBe("");
  });

  it("is not offered when the browser has refused notifications", () => {
    notification.permission = "denied";
    act(() => root.render(hint({ startedAt: Date.now() - 600_000 })));
    expect(host.textContent).toBe("");
  });

  it("closing hides it for this user across turns", () => {
    act(() => root.render(hint({ startedAt: Date.now() - 600_000 })));
    act(() => host.querySelector<HTMLButtonElement>(".longTurnNotifyClose")!.click());
    expect(host.textContent).toBe("");
    act(() => root.render(hint({ turnId: "turn-2", startedAt: Date.now() - 600_000 })));
    expect(host.textContent).toBe("");
    expect(longTurnNotifySuppressed("alice")).toBe(true);
  });

  it("runs the existing opt-in and stops offering after a refusal", async () => {
    const onEnable = vi.fn(async () => { notification.permission = "denied"; });
    act(() => root.render(hint({ startedAt: Date.now() - 600_000, onEnable })));
    await act(async () => { host.querySelector<HTMLButtonElement>(".longTurnNotifyEnable")!.click(); });
    expect(onEnable).toHaveBeenCalledOnce();
    expect(host.textContent).toBe("");
    expect(JSON.parse(window.localStorage.getItem("codex-web-long-turn-notify:alice")!)).toMatchObject({ declined: true });
  });
});
