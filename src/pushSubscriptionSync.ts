type PushRegistration = { pushManager: Pick<PushManager, "getSubscription" | "subscribe"> };

export type PushSyncOptions = {
  registration: PushRegistration | undefined;
  /** This device opted in for the signed-in user. */
  enabled: boolean;
  permission: NotificationPermission;
  /** The server's current VAPID public key, as subscribe() expects it. */
  serverKey: () => Promise<Uint8Array<ArrayBuffer>>;
  save: (subscription: PushSubscriptionJSON) => Promise<unknown>;
  isCancelled?: () => boolean;
  /** Read again before saving: the user may switch notifications off while this runs. */
  stillEnabled?: () => boolean;
};

export type PushSyncResult = "saved" | "renewed" | "removed" | "none";

function sameKey(current: ArrayBuffer | null | undefined, expected: Uint8Array): boolean | null {
  if (!current) return null; // Not exposed by this browser: cannot tell, keep the subscription.
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((value, index) => value === expected[index]);
}

/**
 * Launch-time reconciliation of this device's push subscription.
 *
 * A device that opted in must keep a working subscription without the user
 * noticing: iOS can drop a home-screen app's subscription, and a subscription
 * made for an older server key is rejected by the push service on every send.
 * Previously such a device stayed "enabled" in settings while nothing arrived.
 */
export async function syncPushSubscription(options: PushSyncOptions): Promise<PushSyncResult> {
  const manager = options.registration?.pushManager;
  if (!manager) return "none";
  const current = await manager.getSubscription();
  if (options.isCancelled?.()) return "none";
  if (!options.enabled || options.permission !== "granted") {
    if (!current) return "none";
    await current.unsubscribe();
    return "removed";
  }
  const key = await options.serverKey();
  if (options.isCancelled?.() || options.stillEnabled?.() === false) return "none";
  if (current && sameKey(current.options?.applicationServerKey, key) !== false) {
    await options.save(current.toJSON());
    return "saved";
  }
  if (current) await current.unsubscribe();
  const renewed = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await options.save(renewed.toJSON());
  return "renewed";
}
