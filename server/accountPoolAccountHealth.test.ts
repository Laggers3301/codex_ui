import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBridge } from "./codexBridge.js";
import { AccountPoolBridge, quotaExhaustedUntil } from "./accountPoolBridge.js";
import { guardCommand, guardMatcher } from "../scripts/install-subagent-history-guard.mjs";

const REVOKED = 'failed to fetch codex rate limits: 401 Unauthorized {"error":{"message":"Encountered invalidated oauth token for user, failing request","code":"token_revoked"}}';

/** Minimal app-server double: account reads are scripted per test, everything else succeeds. */
class AccountBridge extends EventEmitter {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  stopped = false;
  delayMs = 0;
  accountRead: () => unknown = () => ({ account: { type: "chatgpt", planType: "pro" } });
  limitsRead: () => unknown = () => ({ rateLimits: { limitId: "codex", primary: { usedPercent: 25, windowDurationMins: 10_080 } } });
  async start(): Promise<void> { this.stopped = false; }
  stop(): void { this.stopped = true; }
  async stopAndWait(): Promise<void> { this.stopped = true; }
  notify(): void {}
  getPendingServerRequests(): [] { return []; }
  respondToServerRequest(): void {}
  rejectServerRequest(): void {}
  getMemoryHeadroom(): number { return 64 * 1024 ** 3; }
  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (this.delayMs && method.startsWith("account/")) await new Promise(resolve => setTimeout(resolve, this.delayMs));
    if (method === "account/read") return this.accountRead();
    if (method === "account/rateLimits/read") return this.limitsRead();
    if (method === "account/usage/read") return { summary: { lifetimeTokens: 1 } };
    if (method === "hooks/list") {
      const home = (params as { cwds: string[] }).cwds[0];
      return { data: [{ hooks: [{ key: "fixture-guard", currentHash: "fixture-hash", sourcePath: path.join(home, "hooks.json"), eventName: "preToolUse", matcher: guardMatcher, command: guardCommand }] }] };
    }
    if (method === "thread/start") return { thread: { id: "new-thread" } };
    if (method === "thread/fork") return { thread: { id: "forked-thread" } };
    return {};
  }
  count(method: string): number { return this.requests.filter(request => request.method === method).length; }
}

const fingerprint = (token: string) => createHash("sha256").update("refresh-token\0").update(token).digest("hex");
const writeAuth = (home: string, token: string, expSeconds = Math.floor(Date.now() / 1000) + 86_400) => {
  const claims = Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url");
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: `x.${claims}.x`, refresh_token: token } }), { mode: 0o600 });
};

function fixture(ids: string[], options: { stateFile?: object; logout?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pool-account-health-"));
  const homes = Object.fromEntries(ids.map(id => { const home = path.join(root, id); fs.mkdirSync(home); return [id, home]; }));
  if (options.stateFile) fs.writeFileSync(path.join(root, "state.json"), JSON.stringify(options.stateFile));
  const bridges = Object.fromEntries(ids.map(id => [id, new AccountBridge()]));
  const make = () => new AccountPoolBridge({
    accounts: ids.map(id => ({ id, label: id, codexHome: homes[id], logoutOnQuotaExhaustion: options.logout?.includes(id) })),
    stateFile: "state.json"
  }, root, (_home, id) => bridges[id] as unknown as CodexBridge);
  return { root, homes, bridges, make, state: () => JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8")), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

afterEach(() => { vi.useRealTimers(); });

describe("quotaExhaustedUntil", () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  it("treats allowed=false / a spent window as exhausted until its reset, unless Credits can pay", () => {
    const spent = { ordinaryUsageAllowed: false, rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: future }, credits: { hasCredits: false, balance: null }, rateLimitReachedType: "rate_limit_reached" } };
    expect(quotaExhaustedUntil(spent)).toBe(future * 1000);
    expect(quotaExhaustedUntil({ ...spent, rateLimits: { ...spent.rateLimits, primary: { usedPercent: 100, resetsAt: future - 7200 } } })).toBeNull();
    expect(quotaExhaustedUntil({ ...spent, rateLimits: { ...spent.rateLimits, credits: { hasCredits: true, balance: "12.5" } } })).toBeNull();
    expect(quotaExhaustedUntil({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 40 } } })).toBe(Number.POSITIVE_INFINITY);
    expect(quotaExhaustedUntil({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 99 } } })).toBeNull();
    expect(quotaExhaustedUntil({ rateLimits: { limitId: "other", primary: { usedPercent: 100 } } })).toBeNull();
  });
});

describe("account login failures (A/B/F)", () => {
  it("latches token_revoked from a quota read, persists it per credential, stops polling, re-probes after 6 h and clears on re-login", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    const f = fixture(["a", "b"], { logout: ["a"] });
    writeAuth(f.homes.a, "fixture-old");
    const a = f.bridges.a;
    a.limitsRead = () => { throw new Error(REVOKED); };
    const pool = f.make();
    const reauth: unknown[] = [], diagnostics: Array<{ code: string; suppressed?: number }> = [];
    pool.on("accountReauthRequired", event => reauth.push(event));
    pool.on("accountAuthDiagnostic", row => diagnostics.push(row));
    try {
      const [first] = await pool.refreshAccountData(true);
      expect(first.health).toBe("degraded");
      expect(first.errors[0]).toContain("登录已失效（token_revoked）");
      expect(first.routingBlockedReason).toBe("reauth");
      expect(f.state().authFailures.a).toMatchObject({ code: "token_revoked", credentialFingerprint: fingerprint("fixture-old") });
      expect(reauth).toEqual([{ accountId: "a", label: "a", code: "token_revoked" }]);
      const readsAfterLatch = a.count("account/rateLimits/read");

      // 30 s quota-logout ticks and repeated forced refreshes no longer reach upstream.
      for (let i = 0; i < 20; i++) {
        vi.setSystemTime(Date.now() + 31_000);
        await pool.checkQuotaLogout();
        await pool.refreshAccountData(true);
      }
      expect(a.count("account/rateLimits/read")).toBe(readsAfterLatch);
      expect(a.count("account/read")).toBe(1);
      expect((await pool.refreshAccountData(false))[0].errors[0]).toContain("token_revoked");

      // One re-verification per 6 h while the same credential is installed.
      vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
      await pool.refreshAccountData(true);
      expect(a.count("account/rateLimits/read")).toBe(readsAfterLatch + 1);
      expect(reauth).toHaveLength(1);
      expect(diagnostics.filter(row => row.code === "token_revoked").length).toBeLessThanOrEqual(3);

      // A new device login (new refresh-token identity) clears the latch on the next read.
      a.limitsRead = () => ({ rateLimits: { limitId: "codex", primary: { usedPercent: 10 } } });
      writeAuth(f.homes.a, "fixture-new");
      vi.setSystemTime(Date.now() + 61_000);
      const [recovered] = await pool.refreshAccountData(true);
      expect(recovered.health).toBe("ready");
      expect(recovered.errors).toEqual([]);
      expect(recovered.routingBlockedReason).toBeNull();
      expect(f.state().authFailures).toEqual({});
    } finally { pool.stop(); f.cleanup(); }
  });

  it("does not latch a revoked-token error that raced with a credential replacement", async () => {
    const f = fixture(["a"]);
    writeAuth(f.homes.a, "fixture-old");
    f.bridges.a.limitsRead = () => { writeAuth(f.homes.a, "fixture-new"); throw new Error(REVOKED); };
    const pool = f.make();
    try {
      await pool.refreshAccountData(true);
      expect(f.state().authFailures).toEqual({});
    } finally { pool.stop(); f.cleanup(); }
  });

  it("treats account/read account:null as a missing login, skips quota reads and recovers when credentials appear", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    const f = fixture(["a", "b"]);
    const a = f.bridges.a;
    a.accountRead = () => ({ account: null, requiresOpenaiAuth: true });
    const pool = f.make();
    const reauth: unknown[] = [];
    pool.on("accountReauthRequired", event => reauth.push(event));
    try {
      const [first] = await pool.refreshAccountData(true);
      expect(first.errors[0]).toContain("登录失效（account_missing）");
      expect(a.count("account/rateLimits/read")).toBe(0);
      expect(f.state().authFailures.a).toMatchObject({ code: "account_missing", credentialFingerprint: null });
      expect(pool.getNewThreadAccount("gpt-6.2-sol", null).id).toBe("b");
      vi.setSystemTime(Date.now() + 31_000);
      await pool.refreshAccountData(true);
      expect(a.count("account/read")).toBe(1);

      // A restart keeps the persisted latch without alerting again.
      pool.stop();
      const restarted = f.make();
      restarted.on("accountReauthRequired", event => reauth.push(event));
      try {
        a.accountRead = () => ({ account: { type: "chatgpt", planType: "pro" } });
        writeAuth(f.homes.a, "fixture-login");
        vi.setSystemTime(Date.now() + 31_000);
        const [recovered] = await restarted.refreshAccountData(true);
        expect(recovered.health).toBe("ready");
        expect(reauth).toHaveLength(1);
      } finally { restarted.stop(); }
    } finally { pool.stop(); f.cleanup(); }
  });
});

describe("routing around login failures and spent allowance (C/D)", () => {
  const now = Date.parse("2026-12-06T00:00:00Z");
  const future = Math.floor(now / 1000) + 25 * 86_400;
  const snapshot = (limits: object, updatedMinutesAgo = 0) => ({ limits, usage: {}, limitsUpdatedAt: new Date(now - updatedMinutesAgo * 60_000).toISOString() });
  const exhaustedLimits = { ordinaryUsageAllowed: false, rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: future }, credits: { hasCredits: false, balance: null }, rateLimitReachedType: "rate_limit_reached" } };

  function routingFixture() {
    const f = fixture(["revoked", "exhausted", "stale", "fresh", "renewal"], { stateFile: {
      quotaSnapshots: {
        // The revoked account's last snapshot says 100% left: it must not be ranked first.
        revoked: snapshot({ rateLimits: { limitId: "codex", primary: { usedPercent: 0 } } }, 30 * 60),
        exhausted: snapshot(exhaustedLimits),
        stale: snapshot({ rateLimits: { limitId: "codex", primary: { usedPercent: 0 } } }, 60),
        fresh: snapshot({ rateLimits: { limitId: "codex", primary: { usedPercent: 60 } } }),
        renewal: snapshot({ rateLimits: { limitId: "codex", primary: { usedPercent: 0 } } })
      },
      authFailures: {
        revoked: { code: "token_revoked", credentialFingerprint: fingerprint("revoked-token") },
        renewal: { code: "refresh_token_reused", credentialFingerprint: fingerprint("renewal-token") }
      }
    } });
    writeAuth(f.homes.revoked, "revoked-token");
    writeAuth(f.homes.renewal, "renewal-token", Math.floor(now / 1000) + 3 * 86_400);
    // Keep the background re-read that a stale snapshot schedules from changing the fixture.
    for (const bridge of Object.values(f.bridges)) bridge.request = (method: string, params?: unknown) => method.startsWith("account/") ? new Promise(() => {}) : AccountBridge.prototype.request.call(bridge, method, params);
    return f;
  }

  it("never starts a new conversation on an account that needs a login or has spent its allowance, and ranks stale quota as unknown", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const f = routingFixture();
    const pool = f.make();
    try {
      expect(pool.getNewThreadAccount("gpt-6.2-sol", null).id).toBe("fresh");
      await pool.request("thread/start", { model: "gpt-6.2-sol" });
      expect(pool.getKnownThreadAccount("new-thread")?.id).toBe("fresh");
      expect(pool.getBranchRoutingDecision("some-thread", "gpt-6.2-sol").targetAccount.id).toBe("fresh");
      const accounts = await pool.refreshAccountData(false);
      expect(Object.fromEntries(accounts.map(account => [account.id, account.routingBlockedReason]))).toEqual({
        revoked: "reauth", exhausted: "quota_exhausted", stale: null, fresh: null, renewal: "reauth"
      });
      expect(accounts.find(account => account.selectedForNewThreads)?.id).toBe("fresh");
    } finally { pool.stop(); f.cleanup(); }
  });

  it("rejects turns on bound conversations with machine-readable codes, but keeps history readable", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const f = routingFixture();
    const pool = f.make();
    try {
      pool.assignThreadsToAccount(["t-revoked"], "revoked");
      pool.assignThreadsToAccount(["t-exhausted"], "exhausted");
      pool.assignThreadsToAccount(["t-renewal"], "renewal");
      await expect(pool.request("turn/start", { threadId: "t-revoked" })).rejects.toMatchObject({
        code: "account_reauth_required", message: expect.stringContaining("账号 revoked 登录已失效，可一键换到其他账号继续（保留上下文）")
      });
      await expect(pool.request("turn/start", { threadId: "t-exhausted" })).rejects.toMatchObject({
        code: "account_quota_exhausted", message: expect.stringMatching(/额度已用尽，12\/31 \d\d:\d\d 重置，可一键换到其他账号继续/)
      });
      // A failed proactive renewal leaves the access token usable until it expires.
      await expect(pool.request("turn/start", { threadId: "t-renewal" })).resolves.toEqual({});
      await expect(pool.request("thread/read", { threadId: "t-revoked" })).resolves.toEqual({});
      // Branch targets: an explicit unusable target is refused, the automatic choice avoids it.
      expect(() => pool.getBranchRoutingDecision("t-exhausted", "gpt-6.2-sol", "revoked")).toThrow(/登录已失效/);
      expect(pool.getBranchRoutingDecision("t-exhausted", "gpt-6.2-sol").targetAccount.id).toBe("fresh");
      // A routing refusal is not a runtime fault.
      expect((await pool.refreshAccountData(false)).find(account => account.id === "exhausted")?.lastError).toBeNull();
    } finally { pool.stop(); f.cleanup(); }
  });

  it("refuses a new conversation with a clear error when no account can serve it", async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const f = fixture(["revoked", "exhausted"], { stateFile: {
      quotaSnapshots: { exhausted: snapshot(exhaustedLimits) },
      authFailures: { revoked: { code: "token_revoked", credentialFingerprint: fingerprint("revoked-token") } }
    } });
    writeAuth(f.homes.revoked, "revoked-token");
    const pool = f.make();
    try {
      expect(() => pool.getNewThreadAccount("gpt-6.2-sol", null)).toThrow(/当前没有可接新会话的账号/);
      // Non-conversation requests (catalogs, skills) still reach a runtime.
      await expect(pool.request("model/list", {})).resolves.toEqual({});
    } finally { pool.stop(); f.cleanup(); }
  });
});
