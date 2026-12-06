import fs from "node:fs";
import path from "node:path";
import webpush from "web-push";
import { serverConfig } from "./config.js";
import type { ProjectStore } from "./db.js";
import { pushPreviewText } from "./pushProtocol.js";

const keyPath = path.join(serverConfig.dataDir, "web-push-vapid.json");
let initializedKeys: { publicKey: string; privateKey: string } | null = null;

function keys(): { publicKey: string; privateKey: string } {
  if (initializedKeys) return initializedKeys;
  fs.mkdirSync(serverConfig.dataDir, { recursive: true });
  try {
    const created = webpush.generateVAPIDKeys();
    fs.writeFileSync(keyPath, JSON.stringify(created), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stored = JSON.parse(fs.readFileSync(keyPath, "utf8")) as { publicKey: string; privateKey: string };
  if (!stored.publicKey || !stored.privateKey) throw new Error("Invalid Web Push VAPID keys.");
  // Apple Push rejects localhost subjects, even when the signature is valid.
  webpush.setVapidDetails(process.env.CODEX_WEB_VAPID_SUBJECT || "https://codex.example.com", stored.publicKey, stored.privateKey);
  initializedKeys = stored;
  return stored;
}

export function pushPublicKey(): string {
  return keys().publicKey;
}

/**
 * Pushes leave through the local proxy; a dropped connection ("socket hang up"),
 * a push-service 5xx or 429 says nothing about the subscription. One delayed
 * retry keeps a "回答完成" notification from being lost to a blip, while 4xx
 * answers (404/410 gone, 400/403/413 rejected) are final and not retried.
 */
function isTransientPushFailure(error: unknown): boolean {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode !== "number" || statusCode === 429 || statusCode >= 500;
}

function pushRetryDelayMs(): number {
  const configured = Number(process.env.CODEX_WEB_PUSH_RETRY_DELAY_MS);
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 30_000) : 2_000;
}

export async function sendUserPush(
  store: ProjectStore,
  userId: string,
  payload: { type: "completed" | "approval" | "question" | "failed" | "test" | "account"; threadId: string; projectId?: string; title: string; body: string; preview?: string }
): Promise<{ subscriptions: number; accepted: number; failed: number }> {
  const subscriptions = store.listPushSubscriptions(userId);
  if (!subscriptions.length) return { subscriptions: 0, accepted: 0, failed: 0 };
  keys();
  const results = await Promise.all(subscriptions.map(async (subscription) => {
    try {
      const { preview, ...message } = payload;
      // Account alerts concern no conversation: keep their own title and body.
      if (subscription.includePreview !== false && payload.type !== "account") {
        const name = pushPreviewText(store.getThreadOwner(payload.threadId)?.displayName || "Codex 对话", 48);
        // A failure title already names the cause ("上游容量不足，已自动中断"), so it is kept as the label.
        message.title = `${name} · ${payload.type === "question" ? "等待回答" : payload.type === "completed" ? "回答完成" : payload.type === "approval" ? "等待批准" : payload.type === "failed" ? payload.title : "通知测试"}`;
        message.body = pushPreviewText(preview || payload.body);
      }
      const deliver = () => webpush.sendNotification(subscription, JSON.stringify(message), { TTL: 3600, timeout: 10_000, urgency: payload.type === "completed" ? "normal" : "high" });
      try {
        await deliver();
      } catch (error) {
        if (!isTransientPushFailure(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, pushRetryDelayMs()));
        await deliver();
      }
      return true;
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 404 || statusCode === 410) store.removePushSubscription(userId, subscription.endpoint);
      else console.warn("Web Push delivery failed", { userId, statusCode, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }));
  return { subscriptions: subscriptions.length, accepted: results.filter(Boolean).length, failed: results.filter(value => !value).length };
}
