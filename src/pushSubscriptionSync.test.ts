import { describe, expect, it, vi } from "vitest";
import { syncPushSubscription } from "./pushSubscriptionSync";

const key = (...values: number[]) => Uint8Array.from(values) as Uint8Array<ArrayBuffer>;

function fakeSubscription(endpoint: string, serverKey: Uint8Array | null) {
  return {
    endpoint,
    options: { applicationServerKey: serverKey ? serverKey.slice().buffer : null, userVisibleOnly: true },
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } })
  };
}

function fakeRegistration(current: ReturnType<typeof fakeSubscription> | null) {
  const created = fakeSubscription("https://web.push.apple.com/new", key(1, 2, 3));
  return {
    created,
    registration: { pushManager: {
      getSubscription: vi.fn(async () => current as unknown as PushSubscription | null),
      subscribe: vi.fn(async () => created as unknown as PushSubscription)
    } }
  };
}

describe("launch-time push subscription sync", () => {
  it("re-subscribes an opted-in device whose subscription disappeared", async () => {
    const { registration, created } = fakeRegistration(null);
    const save = vi.fn(async () => ({ ok: true }));
    await expect(syncPushSubscription({ registration, enabled: true, permission: "granted", serverKey: async () => key(1, 2, 3), save })).resolves.toBe("renewed");
    expect(registration.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: key(1, 2, 3) });
    expect(save).toHaveBeenCalledWith(created.toJSON());
  });

  it("replaces a subscription made for an older server key", async () => {
    const stale = fakeSubscription("https://web.push.apple.com/old", key(9, 9, 9));
    const { registration } = fakeRegistration(stale);
    const save = vi.fn(async () => ({ ok: true }));
    await expect(syncPushSubscription({ registration, enabled: true, permission: "granted", serverKey: async () => key(1, 2, 3), save })).resolves.toBe("renewed");
    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://web.push.apple.com/new" }));
  });

  it("re-registers a valid subscription with the server, also when the browser hides its key", async () => {
    for (const current of [fakeSubscription("https://fcm.googleapis.com/a", key(1, 2, 3)), fakeSubscription("https://fcm.googleapis.com/b", null)]) {
      const { registration } = fakeRegistration(current);
      const save = vi.fn(async () => ({ ok: true }));
      await expect(syncPushSubscription({ registration, enabled: true, permission: "granted", serverKey: async () => key(1, 2, 3), save })).resolves.toBe("saved");
      expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
      expect(current.unsubscribe).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledWith(current.toJSON());
    }
  });

  it("removes the local subscription when this device is not opted in or permission was withdrawn", async () => {
    for (const [enabled, permission] of [[false, "granted"], [true, "denied"], [true, "default"]] as const) {
      const current = fakeSubscription("https://web.push.apple.com/x", key(1));
      const { registration } = fakeRegistration(current);
      const serverKey = vi.fn(async () => key(1));
      await expect(syncPushSubscription({ registration, enabled, permission, serverKey, save: vi.fn() })).resolves.toBe("removed");
      expect(current.unsubscribe).toHaveBeenCalled();
      expect(serverKey).not.toHaveBeenCalled();
    }
    const { registration } = fakeRegistration(null);
    await expect(syncPushSubscription({ registration, enabled: false, permission: "default", serverKey: vi.fn(), save: vi.fn() })).resolves.toBe("none");
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
  });

  it("does not resubscribe or re-save when notifications were switched off meanwhile", async () => {
    const stale = fakeSubscription("https://web.push.apple.com/old", key(9));
    const { registration } = fakeRegistration(stale);
    const save = vi.fn();
    await expect(syncPushSubscription({ registration, enabled: true, permission: "granted", serverKey: async () => key(1, 2, 3), save, stillEnabled: () => false })).resolves.toBe("none");
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("does nothing without a service worker registration or after the user changed", async () => {
    await expect(syncPushSubscription({ registration: undefined, enabled: true, permission: "granted", serverKey: vi.fn(), save: vi.fn() })).resolves.toBe("none");
    const { registration } = fakeRegistration(null);
    const save = vi.fn();
    await expect(syncPushSubscription({ registration, enabled: true, permission: "granted", serverKey: async () => key(1), save, isCancelled: () => true })).resolves.toBe("none");
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
