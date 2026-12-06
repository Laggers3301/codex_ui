import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupStagingDirectories, DeviceAuthorization, STAGING_RETENTION_MS, type AuthorizationHost } from "./deviceAuthorization.js";
import type { CodexBridge } from "./codexBridge.js";

const DAY = 24 * 60 * 60_000;
let root: string;
let outside: string;
const now = Date.parse("2026-12-06T12:00:00.000Z");

/** A staging directory exactly as DeviceAuthorization writes it. */
function staged(status: string, ageMs: number, options: { error?: string; extra?: string; previousAuth?: boolean; id?: string; manifestId?: string } = {}): string {
  const id = options.id ?? randomUUID();
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, "home", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "home", "config.toml"), "cli_auth_credentials_store = \"file\"\n");
  fs.writeFileSync(path.join(dir, "home", "logs_2.sqlite"), "runtime log");
  if (options.previousAuth) fs.writeFileSync(path.join(dir, "home", "previous-auth.json"), "{}");
  if (options.extra) fs.mkdirSync(path.join(dir, options.extra));
  const at = new Date(now - ageMs).toISOString();
  const manifest = path.join(dir, "session.json");
  fs.writeFileSync(manifest, JSON.stringify({ id: options.manifestId ?? id, accountId: "a", status, createdAt: at, updatedAt: at, error: options.error }));
  fs.utimesSync(manifest, new Date(now - ageMs), new Date(now - ageMs));
  return id;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "device-auth-cleanup-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "device-auth-outside-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("device-authorization staging cleanup", () => {
  it("removes finished or expired sessions older than seven days and nothing else", async () => {
    const old = 8 * DAY;
    const completed = staged("completed", old);
    const failed = staged("failed", old, { error: "authorization_failed" });
    const mismatch = staged("failed", old, { error: "account_mismatch" });
    const expired = staged("awaiting_authorization", old);
    const starting = staged("starting", old);
    const recent = staged("completed", 6 * DAY);
    const pending = staged("authorized_waiting_idle", old);
    const verifying = staged("verifying", old);
    const replaced = staged("completed", old, { previousAuth: true });
    const unexpected = staged("completed", old, { extra: "previous-quota-logout" });
    const mislabeled = staged("completed", old, { manifestId: randomUUID() });
    const damaged = staged("completed", old);
    fs.writeFileSync(path.join(root, damaged, "session.json"), "{not json");
    fs.utimesSync(path.join(root, damaged, "session.json"), new Date(now - old), new Date(now - old));
    // Not created by DeviceAuthorization: other names, plain files and links.
    fs.mkdirSync(path.join(root, "notes"));
    fs.writeFileSync(path.join(root, randomUUID()), "file");
    const victim = path.join(outside, "keep.txt");
    fs.writeFileSync(victim, "outside");
    fs.writeFileSync(path.join(outside, "session.json"), JSON.stringify({ status: "completed", createdAt: "2000-01-01T00:00:00Z" }));
    const link = randomUUID();
    fs.symlinkSync(outside, path.join(root, link));

    const dryRun = await cleanupStagingDirectories(root, { now, dryRun: true });
    expect(dryRun.removed.sort()).toEqual([completed, expired, failed, mismatch, starting].sort());
    expect(fs.existsSync(path.join(root, completed))).toBe(true);

    const result = await cleanupStagingDirectories(root, { now });
    expect(result.removed.sort()).toEqual([completed, expired, failed, mismatch, starting].sort());
    for (const id of result.removed) expect(fs.existsSync(path.join(root, id))).toBe(false);
    const reasons = Object.fromEntries(result.kept.map(({ id, reason }) => [id, reason]));
    expect(reasons).toMatchObject({
      [recent]: "recent", [pending]: "pending", [verifying]: "pending", [replaced]: "previous-credentials",
      [unexpected]: "unexpected-layout", [mislabeled]: "unexpected-manifest", [damaged]: "unreadable",
      notes: "unexpected-name", [link]: "not-a-directory"
    });
    expect(fs.readFileSync(victim, "utf8")).toBe("outside");
    expect(fs.existsSync(path.join(root, "notes"))).toBe(true);
    expect(STAGING_RETENTION_MS).toBe(7 * DAY);
  });

  it("treats a missing staging root as nothing to do", async () => {
    expect(await cleanupStagingDirectories(path.join(root, "missing"), { now })).toEqual({ removed: [], kept: [] });
  });
});

describe("DeviceAuthorization manager", () => {
  function host(): AuthorizationHost {
    const native = new EventEmitter() as EventEmitter & Partial<CodexBridge>;
    Object.assign(native, {
      start: async () => {}, stop: () => {}, stopAndWait: async () => {},
      request: vi.fn(async () => ({ userCode: "FIXT-ABCD", verificationUrl: "https://auth.openai.com/codex/device" }))
    });
    return {
      authorizationTarget: () => ({ home: root, expected: { stamp: 1, fingerprint: "private-fixture" }, version: "0.163.0" }),
      createDeviceAuthorizationBridge: () => native as unknown as CodexBridge,
      installAuthorizedCredentials: vi.fn(async () => "busy" as const),
      verifyAuthorizedAccount: vi.fn(async () => true)
    };
  }

  it("cleans up at startup and never removes sessions it is still driving", async () => {
    const realNow = Date.now();
    const oldCompleted = staged("completed", now - realNow + 8 * DAY);
    const oldPending = staged("authorized_waiting_idle", now - realNow + 8 * DAY);
    const manager = new DeviceAuthorization(host(), root);
    try {
      const startup = await manager.startupCleanup;
      expect(startup?.removed).toEqual([oldCompleted]);
      expect(fs.existsSync(path.join(root, oldPending))).toBe(true);
      const fresh = await manager.start("b");
      expect(fresh.status).toBe("awaiting_authorization");
      // Even a far-future daily run keeps the live login and the pending install.
      const later = await manager.cleanupStaging(realNow + 30 * DAY);
      expect(later?.removed).toEqual([]);
      expect(fs.existsSync(path.join(root, fresh.id))).toBe(true);
      expect(manager.status(fresh.id).status).toBe("awaiting_authorization");
    } finally {
      manager.close();
    }
    expect(await manager.cleanupStaging(realNow + 30 * DAY)).toBeNull();
  });
});
