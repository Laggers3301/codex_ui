import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import webpush from "web-push";
vi.mock("web-push", () => ({ default: {
  generateVAPIDKeys: vi.fn(() => ({ publicKey: "fixture-public", privateKey: "fixture-private" })),
  setVapidDetails: vi.fn(), sendNotification: vi.fn()
} }));

const failure = (statusCode?: number) => Object.assign(new Error(statusCode ? `HTTP ${statusCode}` : "socket hang up"), statusCode ? { statusCode } : {});

it("retries a push once after a transient failure and never retries a final rejection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-retry-"));
  vi.stubEnv("CODEX_WEB_DATA_DIR", dir); vi.stubEnv("CODEX_WEB_PUSH_RETRY_DELAY_MS", "1"); vi.resetModules();
  const send = vi.mocked(webpush.sendNotification);
  try {
    const { sendUserPush } = await import("./webPush.js");
    const removed: string[] = [];
    const store = { listPushSubscriptions: () => [{ endpoint: "https://web.push.apple.com/a", keys: {} }],
      getThreadOwner: () => ({ displayName: "fixture" }), removePushSubscription: (_user: string, endpoint: string) => removed.push(endpoint) };
    const payload = { type: "completed" as const, threadId: "thread", title: "Codex 回答完成", body: "点开查看" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Network blip (seen in production as "socket hang up"), push-service 503 and 429: one retry delivers it.
    for (const first of [failure(), failure(503), failure(429)]) {
      send.mockReset(); send.mockRejectedValueOnce(first).mockResolvedValueOnce({ statusCode: 201 } as never);
      await expect(sendUserPush(store as any, "fixture", payload)).resolves.toEqual({ subscriptions: 1, accepted: 1, failed: 0 });
      expect(send).toHaveBeenCalledTimes(2);
    }
    // Still failing after the retry: counted as failed, subscription kept.
    send.mockReset(); send.mockRejectedValue(failure());
    await expect(sendUserPush(store as any, "fixture", payload)).resolves.toEqual({ subscriptions: 1, accepted: 0, failed: 1 });
    expect(send).toHaveBeenCalledTimes(2); expect(removed).toEqual([]);
    // Gone and rejected subscriptions are final: no retry; 410 is removed as before.
    for (const status of [410, 403]) {
      send.mockReset(); send.mockRejectedValue(failure(status));
      await expect(sendUserPush(store as any, "fixture", payload)).resolves.toMatchObject({ accepted: 0, failed: 1 });
      expect(send).toHaveBeenCalledTimes(1);
    }
    expect(removed).toEqual(["https://web.push.apple.com/a"]);
    warn.mockRestore();
  } finally { vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(dir, { recursive: true, force: true }); }
});
