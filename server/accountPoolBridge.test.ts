import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBridge } from "./codexBridge.js";
import { accountAppServerArgs, selectAccountCandidate, type AccountRoutingCandidate } from "./accountPoolBridge.js";
import { AccountPoolBridge } from "./accountPoolBridge.js";
import { guardCommand, guardMatcher } from "../scripts/install-subagent-history-guard.mjs";
const guardConfig = {"features.hooks":true,"hooks.state":{"fixture-guard":{trusted_hash:"fixture-hash",enabled:true}}};

class FakeCodexBridge extends EventEmitter {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly failingMethods = new Set<string>();
  stopped = false;

  async start(): Promise<void> { this.stopped = false; }
  stop(): void { this.stopped = true; }
  async stopAndWait(): Promise<void> { this.stopped = true; }
  notify(): void {}
  getPendingServerRequests(): [] { return []; }
  respondToServerRequest(): void {}
  rejectServerRequest(): void {}

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (this.failingMethods.has(method)) throw new Error(`forced ${method} failure`);
    if (method === "hooks/list") {
      const home = (params as {cwds: string[]}).cwds[0];
      return {data:[{hooks:[{key:"fixture-guard",currentHash:"fixture-hash",sourcePath:path.join(home,"hooks.json"),eventName:"preToolUse",matcher:guardMatcher,command:guardCommand}]}]};
    }
    if (method === "thread/start") return { thread: { id: "new-thread" } };
    if (method === "thread/fork") return { thread: { id: "forked-thread" } };
    return method === "thread/unsubscribe" ? { status: "unsubscribed" } : {};
  }
}

class QuotaCodexBridge extends FakeCodexBridge {
  failLimits = false;

  override async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === "account/read") return { account: { type: "chatgpt", planType: "pro" } };
    if (method === "account/rateLimits/read") {
      if (this.failLimits) throw new Error("temporary usage endpoint failure");
      return { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 10_080 } } };
    }
    if (method === "account/usage/read") return { summary: { lifetimeTokens: 123 } };
    return super.request(method, params);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

function candidate(
  id: string,
  remainingPercent: number,
  overrides: Partial<AccountRoutingCandidate> = {}
): AccountRoutingCandidate {
  return {
    id,
    health: "ready",
    remainingPercent,
    creditBalance: -1,
    activeRequests: 0,
    assignedThreadCount: 0,
    ...overrides
  };
}

describe("account-pool routing policy", () => {
  it("logs out only the configured account on live zero allowance, even with Credits, and keeps the latch across restart", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-logout-"));
    const homes = ["cutoff", "other"].map(id => fs.mkdtempSync(path.join(root, id)));
    const files = homes.map(home => path.join(home, "auth.json"));
    for (const file of files) fs.writeFileSync(file, "{}");
    let used = 99.95, fail = false, reset = Date.now() / 1000 + 600, logoutCount = 0;
    class LiveBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/rateLimits/read") {
          if (fail) throw new Error("network unavailable");
          return { rateLimits: { limitId: "codex", primary: { usedPercent: used, resetsAt: reset }, credits: { hasCredits: true, balance: "1000" } } };
        }
        if (method === "account/logout") { logoutCount++; fs.unlinkSync(files[0]); return {}; }
        if (method === "account/read" && !fs.existsSync(files[0])) return { account: null };
        return super.request(method, params);
      }
    }
    const bridge = new LiveBridge();
    const config = { accounts: [
      { id: "cutoff", label: "cutoff", codexHome: homes[0], logoutOnQuotaExhaustion: true },
      { id: "other", label: "other", codexHome: homes[1] }
    ] };
    const fake = (_home: string, id: string) => (id === "cutoff" ? bridge : new QuotaCodexBridge()) as unknown as CodexBridge;
    const pool = new AccountPoolBridge(config, root, fake);
    try {
      await pool.checkQuotaLogout();
      used = 100; fail = true;
      await pool.checkQuotaLogout();
      fail = false; reset = Date.now() / 1000 - 60;
      await pool.checkQuotaLogout();
      expect(logoutCount).toBe(0);
      reset = Date.now() / 1000 + 600;
      await pool.checkQuotaLogout();
      expect(logoutCount).toBe(1);
      expect(bridge.stopped).toBe(true);
      expect(files.map(file => fs.existsSync(file))).toEqual([false, true]);
      expect((await pool.refreshAccountData(true)).find(a => a.id === "cutoff")).toMatchObject({ quotaLogout: "complete", routingBlocked: true, limits: {} });
      expect(pool.getNewThreadAccount("gpt-6.2-sol", null).id).toBe("other");
      pool.assignThreadsToAccount(["historical"], "cutoff");
      await expect(pool.request("turn/start", { threadId: "historical" })).rejects.toMatchObject({ code: "account_quota_logged_out" });
      await expect(pool.request("thread/read", { threadId: "historical" })).resolves.toEqual({});
      const restarted = new AccountPoolBridge(config, root, fake);
      try { expect(() => restarted.getNewThreadAccount("gpt-6.2-sol", null, "cutoff")).toThrow(/额度已用尽/); }
      finally { restarted.stop(); }
    } finally { pool.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("allows native quota detail fallback time without extending ordinary account reads", async () => {
    const temporary=fs.mkdtempSync(path.join(os.tmpdir(), 'quota-fallback-budget-'));
    const budgets=new Map<string,number | undefined>();
    class BudgetBridge extends QuotaCodexBridge {
      override async request(method:string,params?:unknown,timeoutMs?:number):Promise<unknown> {
        budgets.set(method,timeoutMs);
        return super.request(method,params);
      }
    }
    const pool=new AccountPoolBridge({accounts:[{id:'a',label:'a',codexHome:temporary}],stateFile:'state.json'},temporary,()=>new BudgetBridge() as unknown as CodexBridge);
    try {
      await pool.refreshAccountData(true);
      expect(budgets.get('account/read')).toBe(12_000);
      expect(budgets.get('account/rateLimits/read')).toBe(30_000);
      expect(budgets.get('account/usage/read')).toBe(30_000);
    } finally {pool.stop();fs.rmSync(temporary,{recursive:true,force:true});}
  });
  it("reloads a changed device credential only after the account becomes idle, without refreshing or rewriting tokens", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-10T00:00:00Z"));
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"codex-credential-reload-"));
    const file=path.join(dir,"auth.json");
    fs.writeFileSync(file,JSON.stringify({tokens:{refresh_token:"old-fixture"}}));
    class IdleBridge extends QuotaCodexBridge {
      busy=true;
      override async request(method:string,params?:unknown):Promise<unknown> {
        if(method==="thread/loaded/list")return {data:this.busy?["running-thread"]:[]};
        if(method==="thread/read")return {thread:{status:{type:"active"}}};
        return super.request(method,params);
      }
    }
    const old=new IdleBridge(), replacement=new IdleBridge();replacement.busy=false;
    let creates=0;
    const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:dir}],stateFile:"state.json"},dir,()=> (++creates===1?old:replacement) as unknown as CodexBridge);
    try {
      await pool.refreshAccountData(true);
      const fixture=JSON.stringify({tokens:{refresh_token:"new-fixture"}});fs.writeFileSync(file,fixture);
      vi.setSystemTime(Date.now()+61000);await pool.refreshAccountData(true);
      expect(old.stopped).toBe(false);expect(creates).toBe(1);
      old.busy=false;vi.setSystemTime(Date.now()+61000);await pool.refreshAccountData(true);
      expect(old.stopped).toBe(true);expect(creates).toBe(2);
      expect(fs.readFileSync(file,"utf8")).toBe(fixture);
      expect(replacement.requests.filter(x=>x.method==="account/read").map(x=>x.params)).toEqual([{refreshToken:false}]);
      vi.setSystemTime(Date.now()+61000);await pool.refreshAccountData(true);expect(creates).toBe(2);
    } finally {pool.stop();fs.rmSync(dir,{recursive:true,force:true});}
  });
  it("retries transient account-state read failures without rotating credentials", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-retry-"));
    const authPath = path.join(temporary, "auth.json");
    const fixture = JSON.stringify({ tokens: { refresh_token: "fixture-only" } });
    fs.writeFileSync(authPath, fixture, { mode: 0o600 });
    class RetryBridge extends QuotaCodexBridge {
      fail = true;
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read" && this.fail) {
          this.requests.push({ method, params });
          throw new Error("temporary transport timeout");
        }
        return super.request(method, params);
      }
    }
    const fake = new RetryBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      expect((await pool.refreshAccountData(true))[0].health).toBe("degraded");
      expect(fs.readFileSync(authPath, "utf8")).toBe(fixture);
      fake.fail = false;
      vi.setSystemTime(Date.now() + 61_000);
      expect((await pool.refreshAccountData(true))[0].health).toBe("ready");
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }, { refreshToken: false }]);
      expect(fs.readFileSync(authPath, "utf8")).toBe(fixture);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("coalesces twenty concurrent quota readers into one account-state read", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-concurrent-"));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const authEvents: Array<{ code: string }> = [];
      pool.on("accountAuth", event => authEvents.push(event));
      const results = await Promise.all(Array.from({ length: 20 }, () => pool.refreshAccountData(true)));
      expect(results.every(r => r[0].health === "ready")).toBe(true);
      expect(fake.requests.filter(r => r.method === "account/read")).toHaveLength(1);
      expect(fake.requests.filter(r => r.method === "account/rateLimits/read")).toHaveLength(1);
      expect(authEvents).toEqual([]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("rejects duplicate credential directories and copied OAuth refresh sessions", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-duplicate-auth-"));
    const a = path.join(temporary, "a"), b = path.join(temporary, "b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    const create = (homes: string[]) => new AccountPoolBridge({ accounts: homes.map((codexHome, index) => ({ id: `a${index}`, label: `a${index}`, codexHome })), stateFile: "state.json" }, temporary, () => new FakeCodexBridge() as unknown as CodexBridge);
    try {
      expect(() => create([a, a])).toThrow("share one credential directory");
      for (const home of [a, b]) fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { refresh_token: "fixture-only" } }));
      expect(() => create([a, b])).toThrow("share one OAuth refresh session");
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });
  it("keeps account reads non-rotating across repeated forced quota refreshes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-cadence-"));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      await pool.refreshAccountData(true);
      for (let i = 0; i < 3; i++) {
        // Step past the 30 s forced-refresh cooldown so every call reaches the account.
        vi.setSystemTime(Date.now() + 31_000);
        await pool.refreshAccountData(true);
      }
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([
        { refreshToken: false }, { refreshToken: false }, { refreshToken: false }, { refreshToken: false }
      ]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("shares one forced quota wave per 30 s cooldown but re-reads an account whose credentials changed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-force-cooldown-"));
    const homes = ["a", "b"].map(id => fs.mkdtempSync(path.join(root, `${id}-`)));
    homes.forEach((home, index) => fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { refresh_token: `fixture-${index}` } }), { mode: 0o600 }));
    const runtimes = [new QuotaCodexBridge(), new QuotaCodexBridge()];
    const pool = new AccountPoolBridge({ accounts: homes.map((codexHome, index) => ({ id: ["a", "b"][index], label: ["a", "b"][index], codexHome })), stateFile: "state.json" },
      root, (_home, id) => runtimes[id === "a" ? 0 : 1] as unknown as CodexBridge);
    const reads = () => runtimes.map(runtime => runtime.requests.filter(r => r.method === "account/read").length);
    try {
      await pool.refreshAccountData(true);
      expect(reads()).toEqual([1, 1]);
      vi.setSystemTime(Date.now() + 29_000);
      await pool.refreshAccountData(true);
      expect(reads()).toEqual([1, 1]);
      // A device re-login inside the window is visible on the next explicit refresh.
      const changed = path.join(homes[1], "auth.json");
      fs.writeFileSync(changed, JSON.stringify({ tokens: { refresh_token: "fixture-relogin" } }), { mode: 0o600 });
      const stamp = fs.statSync(changed).mtimeMs / 1000 + 5;
      fs.utimesSync(changed, stamp, stamp);
      await pool.refreshAccountData(true);
      expect(reads()).toEqual([1, 2]);
      // Ordinary readers never trigger it, and once read it is cooled down again.
      await pool.refreshAccountData(false);
      await pool.refreshAccountData(true);
      expect(reads()).toEqual([1, 2]);
      vi.setSystemTime(Date.now() + 31_000);
      await pool.refreshAccountData(true);
      expect(reads()).toEqual([2, 3]);
    } finally { pool.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps last known credits across restart and labels failed reads as cached", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-credit-restart-"));
    class CreditsBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        const response = await super.request(method, params);
        if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 100 }, credits: { balance: "62500", hasCredits: true, unlimited: false } } };
        return response;
      }
    }
    const config = { accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" };
    const firstBridge = new CreditsBridge();
    const first = new AccountPoolBridge(config, temporary, () => firstBridge as unknown as CodexBridge);
    let second: AccountPoolBridge | undefined;
    try {
      await first.refreshAccountData(true);
      first.stop();
      const nextBridge = new CreditsBridge(); nextBridge.failLimits = true;
      second = new AccountPoolBridge(config, temporary, () => nextBridge as unknown as CodexBridge);
      const snapshot = await second.refreshAccountData(true);
      expect(snapshot[0].limits).toMatchObject({ rateLimits: { credits: { balance: "62500" } } });
      expect(snapshot[0].errors.some(error => error.startsWith("rateLimits:"))).toBe(true);
      expect(snapshot[0].health).toBe("degraded");
    } finally { first.stop(); second?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("reports a missing account, preserves terminal auth state and detects new device credentials", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00Z"));
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-relogin-"));
    fs.writeFileSync(path.join(temporary, "auth.json"), JSON.stringify({ tokens: { refresh_token: "fixture-old" } }), { mode: 0o600 });
    class LoginBridge extends QuotaCodexBridge {
      signedIn = false;
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read" && !this.signedIn) {
          this.requests.push({ method, params });
          this.emit("stderr", 'Failed to refresh token: refresh_token_reused');
          return { account: null, requiresOpenaiAuth: true };
        }
        return super.request(method, params);
      }
    }
    const fake = new LoginBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const first = await pool.refreshAccountData(true);
      expect(first[0].health).toBe("degraded");
      expect(first[0].lastError).toContain("refresh_token_reused");
      vi.setSystemTime(Date.now() + 16 * 60_000);
      await pool.refreshAccountData(true);
      expect(fake.requests.filter(r => r.method === "account/read").at(-1)?.params).toEqual({ refreshToken: false });
      fake.signedIn = true;
      fs.writeFileSync(path.join(temporary, "auth.json"), JSON.stringify({ tokens: { refresh_token: "fixture-new" } }), { mode: 0o600 });
      // Still inside the 30 s forced-refresh cooldown: the changed auth.json alone makes the account due.
      vi.setSystemTime(Date.now() + 6_000);
      const recovered = await pool.refreshAccountData(true);
      expect(fake.requests.filter(r => r.method === "account/read").at(-1)?.params).toEqual({ refreshToken: false });
      expect(recovered[0].health).toBe("ready");
      expect(recovered[0].errors).toEqual([]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("persists a terminal refresh failure without exposing its credential fingerprint", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-state-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-only" } }), { mode: 0o600 });
    class TerminalRefreshBridge extends QuotaCodexBridge {
      persistedAtFailure: unknown;
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read") {
          this.requests.push({ method, params });
          this.emit("stderr", "Failed to refresh token: refresh_token_reused");
          this.persistedAtFailure = JSON.parse(fs.readFileSync(statePath, "utf8"));
          return { account: { type: "chatgpt", planType: "pro" } };
        }
        return super.request(method, params);
      }
    }
    const config = { accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" };
    const firstBridge = new TerminalRefreshBridge();
    const first = new AccountPoolBridge(config, temporary, () => firstBridge as unknown as CodexBridge);
    let second: AccountPoolBridge | undefined;
    const publicAuthEvents: unknown[] = [];
    first.on("accountAuth", event => publicAuthEvents.push(event));
    try {
      const firstSnapshot = await first.refreshAccountData(true);
      expect(firstSnapshot[0].health).toBe("degraded");
      expect(firstSnapshot[0].errors[0]).toContain("refresh_token_reused");
      const persistedFailure = (firstBridge.persistedAtFailure as { authFailures: Record<string, { code: string; credentialVersion: number; credentialFingerprint?: string }> }).authFailures.a;
      expect(persistedFailure).toMatchObject({ code: "refresh_token_reused", credentialVersion: fs.statSync(authPath).mtimeMs });
      expect(persistedFailure.credentialFingerprint).toMatch(/^[a-f\d]{64}$/i);
      const stateText = fs.readFileSync(statePath, "utf8");
      expect(stateText).not.toContain("fixture-only");
      expect(stateText).not.toContain("\"tokens\"");
      expect(JSON.stringify({ snapshot: firstSnapshot, events: publicAuthEvents })).not.toContain(persistedFailure.credentialFingerprint);
      first.stop();

      const nextBridge = new QuotaCodexBridge();
      second = new AccountPoolBridge(config, temporary, () => nextBridge as unknown as CodexBridge);
      const nextSnapshot = await second.refreshAccountData(true);
      expect(nextBridge.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
      expect(nextSnapshot[0].health).toBe("degraded");
      expect(nextSnapshot[0].errors[0]).toContain("refresh_token_reused");
    } finally { first.stop(); second?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("clears a persisted terminal refresh failure when the refresh-session identity changes", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-version-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    const writeAuth = (marker: string) => fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: marker } }), { mode: 0o600 });
    writeAuth("fixture-old");
    class TerminalRefreshBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read") {
          this.requests.push({ method, params });
          this.emit("stderr", "Failed to refresh token: refresh_token_expired");
          return { account: { type: "chatgpt", planType: "pro" } };
        }
        return super.request(method, params);
      }
    }
    const config = { accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" };
    const first = new AccountPoolBridge(config, temporary, () => new TerminalRefreshBridge() as unknown as CodexBridge);
    let second: AccountPoolBridge | undefined;
    try {
      await first.refreshAccountData(true);
      first.stop();
      const oldMtime = fs.statSync(authPath).mtime;
      writeAuth("fixture-new");
      fs.utimesSync(authPath, oldMtime, oldMtime);
      expect(fs.statSync(authPath).mtime.getTime()).toBe(oldMtime.getTime());

      const nextBridge = new QuotaCodexBridge();
      second = new AccountPoolBridge(config, temporary, () => nextBridge as unknown as CodexBridge);
      const snapshot = await second.refreshAccountData(true);
      expect(nextBridge.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
      expect(snapshot[0].health).toBe("ready");
      expect(snapshot[0].errors).toEqual([]);
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures).toEqual({});
    } finally { first.stop(); second?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("does not clear a terminal refresh failure when the auth file is touched or reformatted with the same token", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-touch-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-same" } }), { mode: 0o600 });
    class TerminalRefreshBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read") {
          this.requests.push({ method, params });
          this.emit("stderr", "Failed to refresh token: refresh_token_reused");
          return { account: { type: "chatgpt", planType: "pro" } };
        }
        return super.request(method, params);
      }
    }
    const config = { accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" };
    const first = new AccountPoolBridge(config, temporary, () => new TerminalRefreshBridge() as unknown as CodexBridge);
    let second: AccountPoolBridge | undefined;
    try {
      await first.refreshAccountData(true);
      first.stop();
      const oldTime = fs.statSync(authPath).mtime;
      fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-same" } }, null, 2), { mode: 0o600 });
      const touchedTime = new Date(Math.max(Date.now(), oldTime.getTime() + 2_000));
      fs.utimesSync(authPath, touchedTime, touchedTime);

      const nextBridge = new QuotaCodexBridge();
      second = new AccountPoolBridge(config, temporary, () => nextBridge as unknown as CodexBridge);
      const snapshot = await second.refreshAccountData(true);
      expect(nextBridge.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
      expect(snapshot[0].health).toBe("degraded");
      expect(snapshot[0].errors[0]).toContain("refresh_token_reused");
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures.a.credentialFingerprint).toMatch(/^[a-f\d]{64}$/i);
    } finally { first.stop(); second?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("migrates legacy numeric failures only on an exact mtime match and binds current token identity", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-legacy-version-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-legacy" } }), { mode: 0o600 });
    fs.writeFileSync(statePath, JSON.stringify({ authFailures: { a: {
      code: "refresh_token_reused", credentialVersion: fs.statSync(authPath).mtimeMs
    } } }));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const snapshot = await pool.refreshAccountData(true);
      expect(snapshot[0].health).toBe("degraded");
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures.a;
      expect(saved.credentialFingerprint).toMatch(/^[a-f\d]{64}$/i);
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("fails closed for malformed credential identity metadata", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-unknown-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-before" } }), { mode: 0o600 });
    fs.writeFileSync(statePath, JSON.stringify({ authFailures: { a: {
      code: "refresh_token_invalidated", credentialVersion: "unknown", credentialFingerprint: "malformed"
    } } }));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    let next: AccountPoolBridge | undefined;
    try {
      const first = await pool.refreshAccountData(true);
      expect(first[0].health).toBe("degraded");
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures.a.credentialFingerprint).toBeNull();
      pool.stop();

      fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-after" } }), { mode: 0o600 });
      const touched = new Date(Date.now() + 2_000);
      fs.utimesSync(authPath, touched, touched);
      const nextBridge = new QuotaCodexBridge();
      next = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => nextBridge as unknown as CodexBridge);
      const second = await next.refreshAccountData(true);
      expect(second[0].health).toBe("degraded");
      expect(nextBridge.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
    } finally { pool.stop(); next?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("uses the active API-key identity instead of a stale OAuth token when auth mode is API key", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-apikey-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ auth_mode: "api_key", OPENAI_API_KEY: "fixture-api-old", tokens: { refresh_token: "fixture-stale-refresh" } }), { mode: 0o600 });
    class TerminalRefreshBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read") {
          this.requests.push({ method, params });
          this.emit("stderr", "Failed to refresh token: refresh_token_reused");
          return { account: { type: "chatgpt", planType: "pro" } };
        }
        return super.request(method, params);
      }
    }
    const config = { accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" };
    const first = new AccountPoolBridge(config, temporary, () => new TerminalRefreshBridge() as unknown as CodexBridge);
    let second: AccountPoolBridge | undefined;
    try {
      await first.refreshAccountData(true);
      first.stop();
      const oldMtime = fs.statSync(authPath).mtime;
      fs.writeFileSync(authPath, JSON.stringify({ auth_mode: "api_key", OPENAI_API_KEY: "fixture-api-new", tokens: { refresh_token: "fixture-stale-refresh" } }), { mode: 0o600 });
      fs.utimesSync(authPath, oldMtime, oldMtime);
      const nextBridge = new QuotaCodexBridge();
      second = new AccountPoolBridge(config, temporary, () => nextBridge as unknown as CodexBridge);
      const snapshot = await second.refreshAccountData(true);
      expect(snapshot[0].health).toBe("ready");
      expect(snapshot[0].errors).toEqual([]);
      expect(nextBridge.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures).toEqual({});
    } finally { first.stop(); second?.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("does not bind an in-flight terminal error to credentials replaced during that request", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-failure-race-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-old" } }), { mode: 0o600 });
    class ReplaceDuringRefreshBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/read") {
          this.requests.push({ method, params });
          this.emit("stderr", "Failed to refresh token: refresh_token_reused");
          const oldMtime = fs.statSync(authPath).mtime;
          fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-new" } }), { mode: 0o600 });
          fs.utimesSync(authPath, oldMtime, oldMtime);
          return { account: { type: "chatgpt", planType: "pro" } };
        }
        return super.request(method, params);
      }
    }
    const fake = new ReplaceDuringRefreshBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const snapshot = await pool.refreshAccountData(true);
      expect(snapshot[0].health).toBe("ready");
      expect(snapshot[0].errors).toEqual([]);
      expect(JSON.parse(fs.readFileSync(statePath, "utf8")).authFailures).toEqual({});
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("loads pre-auth-failure state files without requiring the new field", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-state-legacy-"));
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(statePath, JSON.stringify({ threadAccounts: { "thread-1": "a" }, quotaSnapshots: { a: { limits: {}, usage: {} } } }));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const snapshot = await pool.refreshAccountData(true);
      expect(snapshot[0].health).toBe("ready");
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("ignores persisted auth failure labels outside the canonical terminal-code allowlist", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-state-code-"));
    const authPath = path.join(temporary, "auth.json");
    const statePath = path.join(temporary, "state.json");
    fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-only" } }), { mode: 0o600 });
    fs.writeFileSync(statePath, JSON.stringify({ authFailures: { a: { code: "unrecognized_error", credentialVersion: fs.statSync(authPath).mtimeMs } } }));
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      const snapshot = await pool.refreshAccountData(true);
      expect(snapshot[0].health).toBe("ready");
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([{ refreshToken: false }]);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("keeps terminal auth health degraded after a successful generic RPC and ready status event", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-health-latch-"));
    fs.writeFileSync(path.join(temporary, "auth.json"), JSON.stringify({ tokens: { refresh_token: "fixture-only" } }), { mode: 0o600 });
    const fake = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => fake as unknown as CodexBridge);
    try {
      fake.emit("stderr", "Failed to refresh token: refresh_token_invalidated");
      fake.emit("status", { state: "ready" });
      await expect(pool.request("thread/read", { threadId: "known-thread" })).resolves.toEqual({});
      await expect(pool.request("account/read", { refreshToken: true })).resolves.toMatchObject({ account: { type: "chatgpt" } });
      await expect(pool.requestOnThreadAccount("known-thread", "account/read", { refreshToken: true })).resolves.toMatchObject({ account: { type: "chatgpt" } });
      const snapshot = await pool.refreshAccountData(true);
      expect(fake.requests.filter(r => r.method === "account/read").map(r => r.params)).toEqual([
        { refreshToken: false }, { refreshToken: false }, { refreshToken: false }
      ]);
      expect(snapshot[0].health).toBe("degraded");
      expect(snapshot[0].lastError).toContain("refresh_token_invalidated");
      expect(snapshot[0].lastError).toContain("不代表现有访问令牌");
      expect(snapshot[0].errors[0]).toContain("refresh_token_invalidated");
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("routes PTY input to the starting account before command/exec finishes", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-pty-routing-"));
    const accountA = path.join(temporary, "a");
    const accountB = path.join(temporary, "b");
    fs.mkdirSync(accountA); fs.mkdirSync(accountB);
    let finish: ((value: unknown) => void) | undefined;
    class PendingCommandBridge extends FakeCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "command/exec") {
          this.requests.push({ method, params });
          return new Promise(resolve => { finish = resolve; });
        }
        return super.request(method, params);
      }
    }
    const bridges = [new PendingCommandBridge(), new PendingCommandBridge()];
    let next = 0;
    const pool = new AccountPoolBridge({ accounts: [
      { id: "a", label: "a", codexHome: accountA }, { id: "b", label: "b", codexHome: accountB }
    ], stateFile: "state.json" }, temporary, () => bridges[next++] as unknown as CodexBridge);
    try {
      const command = pool.request("command/exec", { processId: "test-process", command: ["bash"] });
      await vi.waitFor(() => expect(bridges.some(bridge => bridge.requests.some(item => item.method === "command/exec"))).toBe(true));
      const selected = bridges.find(bridge => bridge.requests.some(item => item.method === "command/exec"))!;
      await pool.request("command/exec/write", { processId: "test-process", deltaBase64: "YQ==" });
      expect(selected.requests.some(item => item.method === "command/exec/write")).toBe(true);
      finish?.({ exitCode: 0 });
      await command;
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });
  it("starts a restricted user's thread on the specified account, not the pool default", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-forced-account-"));
    const accountA = path.join(temporary, "account-a");
    const accountB = path.join(temporary, "account-b");
    fs.mkdirSync(accountA);
    fs.mkdirSync(accountB);
    const bridges = [new FakeCodexBridge(), new FakeCodexBridge()];
    let nextBridge = 0;
    try {
      const pool = new AccountPoolBridge({
        accounts: [
          { id: "260803", label: "260803", codexHome: accountA },
          { id: "260901", label: "260901", codexHome: accountB }
        ],
        stateFile: "state.json"
      }, temporary, () => bridges[nextBridge++] as unknown as CodexBridge);
      await pool.startThreadOnAccount("260901", { model: "gpt-6-sol" });
      expect(bridges[0].requests).toHaveLength(0);
      expect(bridges[1].requests).toContainEqual({ method: "thread/start", params: { model: "gpt-6-sol", config: guardConfig } });
      expect(pool.getKnownThreadAccount("new-thread")?.id).toBe("260901");
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
  it("passes an account-local model catalog to that account's app-server", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-model-catalog-"));
    try {
      expect(accountAppServerArgs(temporary)).toEqual(["app-server", "--listen", "stdio://",'-c','thread_unload_delay_secs=60']);
      expect(fs.readFileSync(path.join(temporary, "AGENTS.md"), "utf8")).toContain("默认以简体中文");

      const catalogPath = path.join(temporary, "model-catalog-gpt-5.6-sol-long-context.json");
      fs.writeFileSync(catalogPath, '{"models":[]}');
      expect(accountAppServerArgs(temporary)).toEqual(["app-server", "--listen", "stdio://",'-c','thread_unload_delay_secs=60']);
      expect(accountAppServerArgs(temporary, "api-provider")).toEqual([
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        `model_catalog_json=${JSON.stringify(catalogPath)}`
      ]);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it.each(["codex-account", "api-provider"] as const)("applies supported startup defaults only to GPT accounts, not %s providers", kind => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-startup-context-"));
    const catalogPath = path.join(temporary, "model-catalog-gpt-5.6-sol-long-context.json");
    const original = { models: [
      { slug: "gpt-6-astra", context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 },
      { slug: "gpt-6.1-sol", context_window: 500000, max_context_window: 872000 }
    ] };
    fs.writeFileSync(catalogPath, JSON.stringify(original));
    let windowAtConstruction = 0;
    const bridge = new FakeCodexBridge();
    const pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary, kind }], stateFile: "state.json" }, temporary, () => {
      windowAtConstruction = JSON.parse(fs.readFileSync(catalogPath, "utf8")).models[0].context_window;
      return bridge as unknown as CodexBridge;
    });
    try {
      expect(windowAtConstruction).toBe(kind === "codex-account" ? 500000 : 272000);
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      expect(catalog.models[0].max_context_window).toBe(872000);
      expect(bridge.requests).toEqual([]);
      expect(bridge.stopped).toBe(false);
    } finally { pool.stop(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("retains an unsupported catalog unchanged instead of failing the whole backend startup", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-startup-unsupported-context-"));
    const catalogPath = path.join(temporary, "model-catalog-gpt-5.6-sol-long-context.json");
    const original = JSON.stringify({ models: [{ slug: "gpt-6-astra", context_window: 128000, max_context_window: 128000 }] });
    fs.writeFileSync(catalogPath, original);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let pool: AccountPoolBridge | undefined;
    try {
      pool = new AccountPoolBridge({ accounts: [{ id: "a", label: "a", codexHome: temporary }], stateFile: "state.json" }, temporary, () => new FakeCodexBridge() as unknown as CodexBridge);
      expect(fs.readFileSync(catalogPath, "utf8")).toBe(original);
      expect(warn).toHaveBeenCalled();
    } finally { pool?.stop(); warn.mockRestore(); fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it("atomically applies a refreshed catalog only after the account is idle", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-model-refresh-"));
    const catalogPath = path.join(temporary, "model-catalog-gpt-5.6-sol-long-context.json");
    const previous = `${JSON.stringify({ models: [{ slug: "gpt-6.1-sol", visibility: "list" }] }, null, 2)}\n`;
    const next = `${JSON.stringify({ models: [
      { slug: "gpt-6.1-sol", visibility: "list" },
      { slug: "gpt-6-luna", visibility: "list" }
    ] }, null, 2)}\n`;
    fs.writeFileSync(catalogPath, previous);
    class IdleBridge extends FakeCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "hooks/list") return super.request(method, params);
        this.requests.push({ method, params });
        if (method === "thread/loaded/list") return { data: [] };
        if (method === "thread/start") return { thread: { id: "new-thread" } };
        return {};
      }
    }
    const bridges: IdleBridge[] = [];
    const pool = new AccountPoolBridge({
      accounts: [{ id: "account-a", label: "Account A", codexHome: temporary }],
      stateFile: "state.json"
    }, temporary, () => {
      const bridge = new IdleBridge();
      bridges.push(bridge);
      return bridge as unknown as CodexBridge;
    });
    try {
      expect(pool.modelCatalogTargets()).toEqual([{ id: "account-a", codexHome: temporary, catalogPath }]);
      expect(await pool.applyModelCatalogIfIdle("account-a", next)).toBe("reloaded");
      expect(fs.readFileSync(catalogPath, "utf8")).toBe(next);
      expect(fs.readFileSync(`${catalogPath}.auto-backup`, "utf8")).toBe(previous);
      expect(bridges).toHaveLength(2);
      expect(bridges[0].stopped).toBe(true);
      await pool.startThreadOnAccount("account-a", { model: "gpt-6-luna" });
      expect(bridges[1].requests).toContainEqual({ method: "thread/start", params: { model: "gpt-6-luna", config: guardConfig } });
    } finally {
      pool.stop();
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("defers a catalog reload while a loaded thread is running", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-model-refresh-busy-"));
    const catalogPath = path.join(temporary, "model-catalog-gpt-5.6-sol-long-context.json");
    fs.writeFileSync(catalogPath, '{"models":[{"slug":"gpt-6.1-sol","visibility":"list"}]}');
    class BusyBridge extends FakeCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        this.requests.push({ method, params });
        if (method === "thread/loaded/list") return { data: ["running-thread"] };
        if (method === "thread/read") return { thread: { status: { type: "active" } } };
        return {};
      }
    }
    const bridge = new BusyBridge();
    const pool = new AccountPoolBridge({
      accounts: [{ id: "account-a", label: "Account A", codexHome: temporary }],
      stateFile: "state.json"
    }, temporary, () => bridge as unknown as CodexBridge);
    const before = fs.readFileSync(catalogPath, "utf8");
    try {
      expect(await pool.applyModelCatalogIfIdle("account-a", '{"models":[]}\n')).toBe("busy");
      expect(fs.readFileSync(catalogPath, "utf8")).toBe(before);
      expect(fs.existsSync(`${catalogPath}.auto-backup`)).toBe(false);
    } finally {
      pool.stop();
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("switches an idle runtime without changing its account credentials", async () => {
    const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"codex-runtime-idle-"));
    fs.writeFileSync(path.join(temporary,"auth.json"),'fixture-not-real');
    class IdleUpgradeBridge extends FakeCodexBridge {
      override async request(method:string,params?:unknown) {
        this.requests.push({method,params});
        if(method==="thread/loaded/list")return {data:[]};
        return {};
      }
    }
    const instances:IdleUpgradeBridge[]=[];
    const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:temporary}],stateFile:"state.json"},temporary,()=>{const b=new IdleUpgradeBridge();instances.push(b);return b as unknown as CodexBridge;});
    try {
      expect(await pool.applyRuntimeVersionIfIdle("a","0.162.1")).toBe("reloaded");
      expect(instances).toHaveLength(2);expect(instances[0].stopped).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(temporary,".web-runtime-version.json"),"utf8")).version).toBe("0.162.1");
      expect(fs.readFileSync(path.join(temporary,"auth.json"),"utf8")).toBe('fixture-not-real');
      expect(await pool.applyRuntimeVersionIfIdle("a","0.159.2")).toBe("unchanged");
    }finally{pool.stop();fs.rmSync(temporary,{recursive:true,force:true});}
  });
  it("opts into candidate adoption only on the cold launch, never on replacement or rollback bridges",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"runtime-cold-launch-"));
    const old=process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE;
    process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE="1";
    fs.writeFileSync(path.join(root,"pool.json"),JSON.stringify({accounts:[{id:"fixture",label:"fixture",codexHome:root}],stateFile:"state.json"}));
    let pool:AccountPoolBridge|undefined;
    try{
      pool=AccountPoolBridge.fromFile(path.join(root,"pool.json"));
      const internal=pool as unknown as {accounts:{bridge:{launch:{env:NodeJS.ProcessEnv}}}[];bridgeFactory:(home:string,id:string)=>{launch:{env:NodeJS.ProcessEnv}}};
      expect(internal.accounts[0].bridge.launch.env.CODEX_WEB_RUNTIME_ADOPT_CANDIDATE).toBe("1");
      expect(internal.bridgeFactory(root,"fixture").launch.env.CODEX_WEB_RUNTIME_ADOPT_CANDIDATE).toBe("0");
      expect(internal.bridgeFactory(root,"fixture").launch.env.CODEX_WEB_RUNTIME_ADOPT_CANDIDATE).toBe("0");
      expect(fs.existsSync(path.join(root,".web-runtime-version.json"))).toBe(false);
      expect(fs.existsSync(path.join(root,"auth.json"))).toBe(false);
    }finally{pool?.stop();if(old===undefined)delete process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE;else process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE=old;fs.rmSync(root,{recursive:true,force:true});}
  });
  it("restores the previous pin if a cold-start adopted runtime fails",async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"runtime-cold-recovery-"));
    const file=path.join(root,".web-runtime-version.json"),old=process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE;
    process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE="1";fs.writeFileSync(file,JSON.stringify({version:"0.162.1"}));
    class Runtime extends FakeCodexBridge {
      constructor(readonly index:number){super();}
      override async start(){if(this.index===0){fs.writeFileSync(file,JSON.stringify({version:"0.163.0"}));throw new Error("cold initialization failed");}await super.start();}
    }
    const runtimes:Runtime[]=[];
    const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:root}],stateFile:"pool.json"},root,()=>{const b=new Runtime(runtimes.length);runtimes.push(b);return b as unknown as CodexBridge;});
    try{
      await pool.start();
      expect(runtimes).toHaveLength(2);expect(runtimes[0].stopped).toBe(true);expect(runtimes[1].stopped).toBe(false);
      expect(JSON.parse(fs.readFileSync(file,"utf8")).version).toBe("0.162.1");
      expect(fs.existsSync(path.join(root,"auth.json"))).toBe(false);
    }finally{pool.stop();if(old===undefined)delete process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE;else process.env.CODEX_WEB_AUTO_RUNTIME_UPDATE=old;fs.rmSync(root,{recursive:true,force:true});}
  });

  it("never stops running accounts and restores the previous version on startup failure", async () => {
    for(const busy of [true,false]) {
      const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"codex-runtime-rollback-"));
      fs.writeFileSync(path.join(temporary,".web-runtime-version.json"),JSON.stringify({version:"0.159.2"}));
      class UpgradeBridge extends FakeCodexBridge {
        constructor(readonly index:number){super();}
        override async start(){if(!busy&&this.index===1)throw new Error("replacement failed");await super.start();}
        override async request(method:string,params?:unknown) {
          this.requests.push({method,params});
          if(method==="thread/loaded/list")return {data:busy?["live"]:[]};
          if(method==="thread/read")return {thread:{status:{type:"active"}}};
          return {};
        }
      }
      const instances:UpgradeBridge[]=[];
      const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:temporary}],stateFile:"state.json"},temporary,()=>{const b=new UpgradeBridge(instances.length);instances.push(b);return b as unknown as CodexBridge;});
      try {
        if(busy){expect(await pool.applyRuntimeVersionIfIdle("a","0.162.1")).toBe("busy");expect(instances[0].stopped).toBe(false);}
        else{await expect(pool.applyRuntimeVersionIfIdle("a","0.162.1")).rejects.toThrow("replacement failed");expect(instances).toHaveLength(3);expect(instances[2].stopped).toBe(false);}
        expect(JSON.parse(fs.readFileSync(path.join(temporary,".web-runtime-version.json"),"utf8")).version).toBe("0.159.2");
      }finally{pool.stop();fs.rmSync(temporary,{recursive:true,force:true});}
    }
  });

  it("classifies failed idle probes separately and can retry without stopping the old runtime", async () => {
    const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"codex-runtime-probe-retry-"));
    fs.writeFileSync(path.join(temporary,".web-runtime-version.json"),JSON.stringify({version:"0.162.1"}));
    let fail=true;
    class ProbeBridge extends FakeCodexBridge {
      override async request(method:string,params?:unknown) {
        this.requests.push({method,params});
        if(method==="thread/loaded/list") {
          if(fail)throw new Error("temporary idle probe timeout");
          return {data:[]};
        }
        return {};
      }
    }
    const instances:ProbeBridge[]=[];
    const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:temporary}],stateFile:"state.json"},temporary,()=>{const b=new ProbeBridge();instances.push(b);return b as unknown as CodexBridge;});
    try {
      await expect(pool.applyRuntimeVersionIfIdle("a","0.163.0")).rejects.toMatchObject({stage:"preflight",message:"temporary idle probe timeout"});
      expect(instances[0].stopped).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(temporary,".web-runtime-version.json"),"utf8")).version).toBe("0.162.1");
      fail=false;
      expect(await pool.applyRuntimeVersionIfIdle("a","0.163.0")).toBe("reloaded");
      expect(instances[0].stopped).toBe(true);
    } finally {pool.stop();fs.rmSync(temporary,{recursive:true,force:true});}
  });

  it("retries the automatic updater after cooldown and does not block a newer candidate", async () => {
    const temporary=fs.mkdtempSync(path.join(os.tmpdir(),"codex-runtime-auto-retry-"));
    const pool=new AccountPoolBridge({accounts:[{id:"a",label:"a",codexHome:temporary}],stateFile:"state.json"},temporary,()=>new FakeCodexBridge() as unknown as CodexBridge);
    const exists=fs.existsSync.bind(fs),read=fs.readFileSync.bind(fs),access=fs.accessSync.bind(fs);
    let version="0.163.0",now=0;
    const candidate=(file:unknown)=>String(file).endsWith("/bin/runtime-candidate.json");
    const binary=(file:unknown)=>String(file).includes("/bin/codex-")&&String(file).endsWith("/bin/codex");
    const spies=[
      vi.spyOn(fs,"existsSync").mockImplementation(file=>candidate(file)||exists(file)),
      vi.spyOn(fs,"readFileSync").mockImplementation(((file:any,...args:any[])=>candidate(file)?JSON.stringify({validated:true,version}):(read as any)(file,...args)) as any),
      vi.spyOn(fs,"accessSync").mockImplementation((file,mode)=>{if(!binary(file))access(file,mode);}),
      vi.spyOn(Date,"now").mockImplementation(()=>now),
      vi.spyOn(console,"warn").mockImplementation(()=>{}),
      vi.spyOn(console,"info").mockImplementation(()=>{}),
    ];
    const apply=vi.spyOn(pool,"applyRuntimeVersionIfIdle")
      .mockRejectedValueOnce(new Error("temporary preflight error"))
      .mockResolvedValue("reloaded");
    const check=()=> (pool as unknown as {checkRuntimeUpgrade():Promise<void>}).checkRuntimeUpgrade();
    try {
      await check();expect(apply).toHaveBeenCalledTimes(1);
      now=30_000;await check();expect(apply).toHaveBeenCalledTimes(1);
      now=60_000;await check();expect(apply).toHaveBeenCalledTimes(2);
      apply.mockRejectedValueOnce(new Error("another temporary error"));
      now=120_000;await check();expect(apply).toHaveBeenCalledTimes(3);
      version="0.164.0";await check();expect(apply).toHaveBeenCalledTimes(4);
      expect(apply).toHaveBeenLastCalledWith("a","0.164.0");
    } finally {spies.forEach(spy=>spy.mockRestore());apply.mockRestore();pool.stop();fs.rmSync(temporary,{recursive:true,force:true});}
  });

  it("always gives a new thread to the healthy account with more remaining quota", () => {
    const selected = selectAccountCandidate([
      candidate("260803", 65, { activeRequests: 8, assignedThreadCount: 100 }),
      candidate("260707", 53)
    ]);
    expect(selected.id).toBe("260803");
  });

  it("prefers an opted-in account for new threads while both quota windows allow it", async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-preferred-route-"));
    const standardHome = fs.mkdtempSync(path.join(root, "standard-"));
    const preferredHome = fs.mkdtempSync(path.join(root, "preferred-"));
    let weeklyUsed = 58;
    const standard = new QuotaCodexBridge();
    class PreferredBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/rateLimits/read" && !this.failLimits) {
          return { rateLimits: { primary: { usedPercent: 0 }, secondary: { usedPercent: weeklyUsed } } };
        }
        return super.request(method, params);
      }
    }
    const preferred = new PreferredBridge();
    const pool = new AccountPoolBridge({
      accounts: [
        { id: "standard", label: "Standard", codexHome: standardHome },
        { id: "preferred", label: "Preferred", codexHome: preferredHome, preferForNewThreads: true }
      ]
    }, root, (_home, id) => (id === "preferred" ? preferred : standard) as unknown as CodexBridge);
    try {
      pool.assignThreadsToAccount(["existing"], "standard");
      const snapshots = await pool.refreshAccountData(true);
      expect(snapshots.find(account => account.selectedForNewThreads)?.id).toBe("preferred");
      expect(pool.getNewThreadAccount("gpt-6.2-sol", "fast").id).toBe("preferred");
      expect(pool.getNewThreadAccount("gpt-6.2-sol", "fast", "standard").id).toBe("standard");
      await pool.request("thread/start", { model: "gpt-6.2-sol", serviceTier: "fast" });
      expect(pool.getKnownThreadAccount("new-thread")?.id).toBe("preferred");
      expect(pool.getKnownThreadAccount("existing")?.id).toBe("standard");
      expect(pool.getBranchRoutingDecision("existing").targetAccount.id).toBe("standard");

      // Past the 30 s forced-refresh cooldown, so the refresh reaches both accounts.
      weeklyUsed = 100;
      vi.setSystemTime(Date.now() + 31_000);
      expect((await pool.refreshAccountData(true)).find(account => account.selectedForNewThreads)?.id).toBe("standard");
      expect(pool.getNewThreadAccount("gpt-6.2-sol", "fast").id).toBe("standard");
      await pool.request("thread/start", { model: "gpt-6.2-sol", serviceTier: "fast" });
      expect(pool.getKnownThreadAccount("new-thread")?.id).toBe("standard");
      weeklyUsed = 58;
      preferred.failLimits = true;
      vi.setSystemTime(Date.now() + 31_000);
      expect((await pool.refreshAccountData(true)).find(account => account.selectedForNewThreads)?.id).toBe("standard");
    } finally {
      pool.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { plan: "plus", routingPaused: false, message: "Plus 套餐", code: "plus_routing_disabled" },
    { plan: "pro", routingPaused: true, message: "已暂停分配", code: "account_routing_paused" }
  ])("keeps history and quota readable for blocked routing ($code)", async ({ plan, routingPaused, message, code }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plus-routing-"));
    const proHome = fs.mkdtempSync(path.join(root, "pro-"));
    const plusHome = fs.mkdtempSync(path.join(root, "plus-"));
    const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: plan } })).toString("base64url");
    fs.writeFileSync(path.join(plusHome, "auth.json"), JSON.stringify({ tokens: { access_token: `x.${claims}.x` } }));
    class PlusBridge extends QuotaCodexBridge {
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/rateLimits/read") return { rateLimits: { planType: plan, primary: { usedPercent: 0 } } };
        return super.request(method, params);
      }
    }
    const plus = new PlusBridge();
    const pro = new QuotaCodexBridge();
    const pool = new AccountPoolBridge({
      accounts: [
        { id: "plus", label: "Plus", codexHome: plusHome, preferForNewThreads: true, routingPaused },
        { id: "pro", label: "Pro", codexHome: proHome }
      ]
    }, root, (_home, id) => (id === "plus" ? plus : pro) as unknown as CodexBridge);
    try {
      expect(pool.getNewThreadAccount("gpt-6.2-sol", "fast").id).toBe("pro");
      pool.assignThreadsToAccount(["old-plus"], "plus");
      const snapshots = await pool.refreshAccountData(true);
      expect(snapshots.find(account => account.id === "plus")).toMatchObject({ health: "ready", selectedForNewThreads: false, routingBlocked: true });
      await pool.request("thread/start", { model: "gpt-6.2-sol", serviceTier: "fast" });
      expect(pool.getKnownThreadAccount("new-thread")?.id).toBe("pro");
      expect(() => pool.getNewThreadAccount("gpt-6.2-sol", null, "plus")).toThrow(message);
      expect(pool.getBranchRoutingDecision("old-plus", "gpt-6.2-sol").targetAccount.id).toBe("pro");
      expect(() => pool.getBranchRoutingDecision("old-plus", "gpt-6.2-sol", "plus")).toThrow(message);
      await expect(pool.startThreadOnAccount("plus", {})).rejects.toMatchObject({ code });
      await expect(pool.forkThreadOnAccount("plus", { threadId: "old-plus" })).rejects.toMatchObject({ code });
      for (const method of ["turn/start", "turn/steer", "thread/queue/add", "thread/queue/start"]) {
        await expect(pool.request(method, { threadId: "old-plus" })).rejects.toMatchObject({ code });
      }
      await pool.request("thread/read", { threadId: "old-plus" });
      expect(plus.requests).toContainEqual({ method: "thread/read", params: { threadId: "old-plus" } });
      expect(pool.getKnownThreadAccount("old-plus")?.id).toBe("plus");
      expect(plus.requests.every(request => request.method.startsWith("account/") || request.method === "thread/read")).toBe(true);
    } finally {
      pool.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("routes a new thread only to an account whose catalog lists the requested model", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-model-aware-route-"));
    const accountA = path.join(temporary, "account-a");
    const accountB = path.join(temporary, "account-b");
    fs.mkdirSync(accountA);
    fs.mkdirSync(accountB);
    fs.writeFileSync(path.join(accountA, "model-catalog-gpt-5.6-sol-long-context.json"), JSON.stringify({
      models: [{ slug: "gpt-6-astra", visibility: "list" }]
    }));
    fs.writeFileSync(path.join(accountB, "model-catalog-gpt-5.6-sol-long-context.json"), JSON.stringify({
      models: [{ slug: "gpt-6-sol", visibility: "list" }]
    }));
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: [
          { id: "account-a", label: "Account A", codexHome: accountA },
          { id: "account-b", label: "Account B", codexHome: accountB }
        ],
        stateFile: "state.json"
      }, temporary, () => {
        const fake = new FakeCodexBridge();
        bridges.push(fake);
        return fake as unknown as CodexBridge;
      });

      expect(pool.getNewThreadAccount("gpt-6-sol", null).id).toBe("account-b");
      expect(() => pool.getNewThreadAccount("gpt-6-sol", null, "account-a")).toThrow(/does not support/);
      expect(() => pool.getNewThreadAccount("no-such-model", null)).toThrow(/No configured Codex account/);
      await pool.request("thread/start", { model: "gpt-6-sol" });

      expect(bridges[0].requests).toHaveLength(0);
      expect(bridges[1].requests).toContainEqual({ method: "thread/start", params: { model: "gpt-6-sol", config: guardConfig } });
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("excludes a degraded account even when it has more quota", () => {
    const selected = selectAccountCandidate([
      candidate("degraded", 100, { health: "degraded" }),
      candidate("healthy", 20)
    ]);
    expect(selected.id).toBe("healthy");
  });

  it("uses active requests and then assigned threads only for equal-quota ties", () => {
    expect(selectAccountCandidate([
      candidate("busy", 80, { activeRequests: 2 }),
      candidate("idle", 80, { activeRequests: 0, assignedThreadCount: 10 })
    ]).id).toBe("idle");

    expect(selectAccountCandidate([
      candidate("many", 80, { assignedThreadCount: 11 }),
      candidate("few", 80, { assignedThreadCount: 3 })
    ]).id).toBe("few");
  });

  it("uses the largest credits balance when every account has zero remaining quota", () => {
    expect(selectAccountCandidate([
      candidate("less-credits", 0, { creditBalance: 100, activeRequests: 0, assignedThreadCount: 0 }),
      candidate("more-credits", 0, { creditBalance: 20_330.782371, activeRequests: 9, assignedThreadCount: 99 })
    ]).id).toBe("more-credits");
  });

  it("routes both a new thread and a branch to the account with the largest credits balance", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-credits-route-"));
    const accountA = path.join(temporary, "account-a");
    const accountB = path.join(temporary, "account-b");
    fs.mkdirSync(accountA);
    fs.mkdirSync(accountB);
    const bridges: CreditsRoutingBridge[] = [];
    class CreditsRoutingBridge extends QuotaCodexBridge {
      constructor(readonly balance: string) { super(); }
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/rateLimits/read") {
          this.requests.push({ method, params });
          return { rateLimits: { primary: { usedPercent: 100 }, credits: { balance: this.balance, hasCredits: true, unlimited: false } } };
        }
        return super.request(method, params);
      }
    }
    let created = 0;
    const pool = new AccountPoolBridge({
      accounts: [
        { id: "less-credits", label: "Less credits", codexHome: accountA },
        { id: "more-credits", label: "More credits", codexHome: accountB }
      ],
      stateFile: "state.json"
    }, temporary, () => {
      const bridge = new CreditsRoutingBridge(created++ === 0 ? "100" : "20330.7823710000");
      bridges.push(bridge);
      return bridge as unknown as CodexBridge;
    });
    try {
      await pool.refreshAccountData(true);
      await pool.request("thread/start", {});
      expect(bridges[0].requests.some(request => request.method === "thread/start")).toBe(false);
      expect(bridges[1].requests.some(request => request.method === "thread/start")).toBe(true);

      pool.assignThreadsToAccount(["source-thread"], "less-credits");
      const decision = pool.getBranchRoutingDecision("source-thread");
      expect(decision.targetAccount.id).toBe("more-credits");
      await pool.forkThreadOnAccount(decision.targetAccount.id, { threadId: "source-thread" });
      expect(bridges[1].requests.some(request => request.method === "thread/fork")).toBe(true);
    } finally {
      pool.stop();
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("does not let credits override an account with remaining quota", () => {
    expect(selectAccountCandidate([
      candidate("has-quota", 1, { creditBalance: 0, activeRequests: 9 }),
      candidate("credits-only", 0, { creditBalance: 99_999, activeRequests: 0 })
    ]).id).toBe("has-quota");
  });

  it("prefers a known zero-percent balance over an unknown balance", () => {
    expect(selectAccountCandidate([
      candidate("unknown", -1),
      candidate("known", 0)
    ]).id).toBe("known");
  });

  it("uses Credits when subscriptions are exhausted but spends subscription allowance first", () => {
    const spent = candidate("spent", 0);
    const credits = candidate("credits", 0, { hasCredits: true, activeRequests: 8 });
    expect(selectAccountCandidate([spent, credits]).id).toBe("credits");
    expect(selectAccountCandidate([credits, candidate("subscription", 1)]).id).toBe("subscription");
    expect(selectAccountCandidate([spent, { ...credits, health: "degraded" }]).id).toBe("spent");
  });

  it("routes a real new-thread request to cached Credits when all subscriptions are spent", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "credit-routing-"));
    const runtimes: FakeCodexBridge[] = [];
    class CreditsBridge extends FakeCodexBridge {
      constructor(private credits: string) { super(); }
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 100 }, secondary: { usedPercent: 100 }, credits: { balance: this.credits, hasCredits: Number(this.credits) > 0 } } };
        return super.request(method, params);
      }
    }
    for (const id of ["empty", "paid"]) fs.mkdirSync(path.join(root, id));
    const pool = new AccountPoolBridge({ accounts: ["empty", "paid"].map(id => ({ id, label: id, codexHome: path.join(root, id) })), stateFile: "state.json" }, root,
      () => { const runtime = new CreditsBridge(runtimes.length ? "12.5" : "0"); runtimes.push(runtime); return runtime as unknown as CodexBridge; });
    try {
      await pool.refreshAccountData(true);
      await pool.request("thread/start", { model: "gpt-6.1-sol" });
      expect(runtimes[0].requests.some(request => request.method === "thread/start")).toBe(false);
      expect(runtimes[1].requests.some(request => request.method === "thread/start")).toBe(true);
    } finally { pool.stop(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("still chooses deterministically when every account is degraded", () => {
    expect(selectAccountCandidate([
      candidate("lower", 10, { health: "degraded" }),
      candidate("higher", 20, { health: "degraded" })
    ]).id).toBe("higher");
  });

  it("rejects an empty account pool", () => {
    expect(() => selectAccountCandidate([])).toThrow(/no routing candidates/i);
  });

  it("keeps the last known quota when a later rate-limit refresh fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-31T00:00:00Z"));
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-quota-fallback-"));
    const codexHome = path.join(temporary, "account-home");
    fs.mkdirSync(codexHome);
    const quotaBridge = new QuotaCodexBridge();
    try {
      const pool = new AccountPoolBridge({
        accounts: [{ id: "account-a", label: "Account A", codexHome }],
        stateFile: "state.json",
        quotaCacheMs: 5_000
      }, temporary, () => quotaBridge as unknown as CodexBridge);

      const first = await pool.refreshAccountData(true);
      expect(first[0].limits).toMatchObject({ rateLimits: { primary: { usedPercent: 25 } } });

      quotaBridge.failLimits = true;
      vi.setSystemTime(new Date("2026-08-31T00:00:06Z"));
      const second = await pool.refreshAccountData(true);
      expect(second[0].limits).toEqual(first[0].limits);
      expect(second[0].errors.join(" ")).toContain("temporary usage endpoint failure");
      expect(first[0].limitsUpdatedAt).toBe("2026-08-31T00:00:00.000Z");
      expect(second[0].limitsUpdatedAt).toBe(first[0].limitsUpdatedAt);
      expect(second[0].lastCheckedAt).not.toBe(second[0].limitsUpdatedAt);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("deduplicates targeted retries, preserves successful accounts and profiles, and persists the real observation time", async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-targeted-"));
    const runtimes = [new QuotaCodexBridge(), new QuotaCodexBridge()];
    const config = { accounts: runtimes.map((_, i) => ({ id: String(i), label: String(i), codexHome: path.join(root, String(i)) })), stateFile:"state.json" };
    config.accounts.forEach(a=>fs.mkdirSync(a.codexHome));
    const make = () => new AccountPoolBridge(config, root, (_,id) => runtimes[Number(id)] as unknown as CodexBridge);
    const pool = make();
    try {
      const t = Date.now();
      const first = await pool.refreshAccountData(true);
      runtimes[0].failLimits = true;
      vi.setSystemTime(t + 31_000);
      const failed = await pool.refreshAccountData(true);
      expect(failed[0].limitsUpdatedAt).toBe(first[0].limitsUpdatedAt);
      runtimes.forEach(b=>b.requests.length=0);
      runtimes[0].failLimits = false;
      await pool.refreshAccountData(false,true);
      expect(runtimes[0].requests).toHaveLength(0);
      vi.setSystemTime(t + 47_000);
      const [recovered] = await Promise.all(Array.from({length:6},()=>pool.refreshAccountData(false,true)));
      expect(runtimes[0].requests.map(r=>r.method)).toEqual(["account/read","account/rateLimits/read"]);
      expect(runtimes[1].requests).toHaveLength(0);
      expect(recovered[0].errors).toEqual([]);
      expect(recovered[0].limitsUpdatedAt).toBe(new Date(t+47_000).toISOString());
      expect(recovered[1].limitsUpdatedAt).toBe(failed[1].limitsUpdatedAt);
      expect(JSON.parse(fs.readFileSync(path.join(root,"state.json"),"utf8")).quotaSnapshots["0"].limitsUpdatedAt).toBe(recovered[0].limitsUpdatedAt);
    } finally {pool.stop();fs.rmSync(root,{recursive:true,force:true});}
  });

  it("keeps startup, timers, changed credentials, and twenty forced quota reads non-rotating", async () => {
    vi.useFakeTimers();
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-keeper-"));
    const accountA = path.join(temporary, "account-a");
    const accountB = path.join(temporary, "account-b");
    const disabled = path.join(temporary, "disabled");
    fs.mkdirSync(accountA);
    fs.mkdirSync(accountB);
    fs.mkdirSync(disabled);
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: [
          { id: "account-a", label: "Account A", codexHome: accountA },
          { id: "account-b", label: "Account B", codexHome: accountB },
          { id: "disabled", label: "Disabled", codexHome: disabled, enabled: false }
        ],
        stateFile: "state.json",
        authRefreshIntervalMs: 60_000
      }, temporary, () => {
        const fake = new FakeCodexBridge();
        bridges.push(fake);
        return fake as unknown as CodexBridge;
      });

      await pool.start();
      expect(bridges).toHaveLength(2);
      for (const bridge of bridges) {
        expect(bridge.requests.filter((request) => request.method === "account/read")).toEqual([
          { method: "account/read", params: { refreshToken: false } }
        ]);
      }

      // The deprecated cadence setting is accepted but does not create a
      // host-side refresh timer. Advancing beyond several old intervals is inert.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      for (const bridge of bridges) {
        expect(bridge.requests.filter((request) => request.method === "account/read")).toHaveLength(1);
      }

      for (const home of [accountA, accountB]) {
        const authPath = path.join(home, "auth.json");
        fs.writeFileSync(authPath, JSON.stringify({ tokens: { refresh_token: "fixture-only" } }), { mode: 0o600 });
        const stamp = Date.now();
        fs.utimesSync(authPath, new Date(stamp), new Date(stamp));
      }
      await Promise.all(Array.from({ length: 20 }, () => pool.refreshAccountData(true)));
      for (const bridge of bridges) {
        expect(bridge.requests.filter((request) => request.method === "account/read")).toEqual([
          { method: "account/read", params: { refreshToken: false } },
          { method: "account/read", params: { refreshToken: false } }
        ]);
      }

      pool.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      for (const bridge of bridges) {
        expect(bridge.requests.filter((request) => request.method === "account/read")).toHaveLength(2);
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("routes all threads assigned to one account through one app-server bridge", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-context-route-"));
    const codexHome = path.join(temporary, "account-home");
    fs.mkdirSync(codexHome);
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: [{ id: "account-a", label: "Account A", codexHome }],
        stateFile: "state.json"
      }, temporary, () => {
        const bridge = new FakeCodexBridge();
        bridges.push(bridge);
        return bridge as unknown as CodexBridge;
      });
      pool.assignThreadsToAccount(["changed-thread", "other-thread"], "account-a");

      await pool.request("turn/start", { threadId: "changed-thread" });
      await pool.request("turn/start", { threadId: "other-thread" });

      expect(bridges).toHaveLength(1);
      expect(bridges[0].requests).toContainEqual({ method: "turn/start", params: { threadId: "changed-thread" } });
      expect(bridges[0].requests).toContainEqual({ method: "turn/start", params: { threadId: "other-thread" } });
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("uses a native fork when the selected target is the source account", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-fork-route-"));
    const accountA = path.join(temporary, "account-a");
    fs.mkdirSync(accountA);
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: [{ id: "account-a", label: "Account A", codexHome: accountA }],
        stateFile: "state.json"
      }, temporary, () => {
        const fake = new FakeCodexBridge();
        bridges.push(fake);
        return fake as unknown as CodexBridge;
      });
      pool.assignThreadsToAccount(["source-thread"], "account-a");

      expect(pool.getBranchRoutingDecision("source-thread").mode).toBe("native");
      await pool.request("thread/fork", { threadId: "source-thread", lastTurnId: "turn-1" });
      await pool.request("turn/start", { threadId: "forked-thread" });

      expect(bridges[0].requests).toContainEqual({
        method: "thread/fork",
        params: { threadId: "source-thread", lastTurnId: "turn-1", config: guardConfig }
      });
      expect(bridges[0].requests).toContainEqual({ method: "turn/start", params: { threadId: "forked-thread" } });
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("load-balances a branch onto another account and runs its native fork there", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cross-account-route-"));
    const accountA = path.join(temporary, "account-a");
    const accountB = path.join(temporary, "account-b");
    fs.mkdirSync(accountA);
    fs.mkdirSync(accountB);
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: [
          { id: "account-a", label: "Account A", codexHome: accountA },
          { id: "account-b", label: "Account B", codexHome: accountB }
        ],
        stateFile: "state.json"
      }, temporary, () => {
        const fake = new FakeCodexBridge();
        bridges.push(fake);
        return fake as unknown as CodexBridge;
      });
      pool.assignThreadsToAccount(["source-thread"], "account-a");
      const decision = pool.getBranchRoutingDecision("source-thread");
      expect(decision.mode).toBe("cross-account-native");
      expect(decision.sourceAccount?.id).toBe("account-a");
      expect(decision.targetAccount.id).toBe("account-b");
      await pool.forkThreadOnAccount("account-b", {
        threadId: "source-thread",
        path: "/private/source-snapshot.jsonl",
        lastTurnId: "turn-1"
      });
      await pool.request("turn/start", { threadId: "forked-thread" });

      expect(bridges[0].requests).toHaveLength(0);
      expect(bridges[1].requests).toContainEqual({
        method: "thread/fork",
        params: {
          threadId: "source-thread",
          path: "/private/source-snapshot.jsonl",
          lastTurnId: "turn-1",
          config: guardConfig
        }
      });
      expect(bridges[1].requests).toContainEqual({ method: "turn/start", params: { threadId: "forked-thread" } });
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("resumes the same thread on an untried capacity target and rebinds only after success", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-capacity-resume-route-"));
    const homes = ["account-a", "account-b", "account-c"].map(id => path.join(temporary, id));
    homes.forEach(home => fs.mkdirSync(home));
    const bridges: FakeCodexBridge[] = [];
    try {
      const pool = new AccountPoolBridge({
        accounts: homes.map((codexHome, index) => ({ id: `account-${String.fromCharCode(97 + index)}`, label: `Account ${index + 1}`, codexHome })),
        stateFile: "state.json"
      }, temporary, () => {
        const fake = new FakeCodexBridge();
        bridges.push(fake);
        return fake as unknown as CodexBridge;
      });
      pool.assignThreadsToAccount(["source-thread"], "account-a");
      expect(pool.getCapacityFailoverCandidates("source-thread", "gpt-6.2-sol", new Set())).toEqual(["account-b", "account-c"]);
      expect(pool.getCapacityFailoverCandidates("source-thread", "gpt-6.2-sol", new Set(["account-b"]))).toEqual(["account-c"]);
      expect(pool.getCapacityFailoverRoutingDecision("source-thread", "gpt-6.2-sol", new Set(["account-a"]))?.targetAccount.id).toBe("account-b");
      expect(pool.getCapacityFailoverRoutingDecision("source-thread", "gpt-6.2-sol", new Set(), "account-c")?.targetAccount.id).toBe("account-c");
      expect(pool.getCapacityFailoverRoutingDecision("source-thread", "gpt-6.2-sol", new Set(["account-c"]), "account-c")).toBeNull();
      expect(pool.getCapacityFailoverRoutingDecision("source-thread", "gpt-6.2-sol", new Set(), "account-a")).toBeNull(); // never the current account
      expect(pool.getCapacityFailoverRoutingDecision("source-thread", "gpt-6.2-sol", new Set(["account-b", "account-c"]))).toBeNull();
      expect(pool.getAccountLabel("account-c")).toBe("Account 3");

      await pool.resumeThreadOnAccount("account-c", { threadId: "source-thread", path: "/private/source.jsonl", model: "gpt-6.2-sol" });
      await pool.request("turn/start", { threadId: "source-thread" });
      expect(bridges[0].requests).toHaveLength(0);
      expect(bridges[2].requests).toContainEqual({
        method: "thread/resume",
        params: { threadId: "source-thread", path: "/private/source.jsonl", model: "gpt-6.2-sol", config: guardConfig }
      });
      expect(bridges[2].requests).toContainEqual({ method: "turn/start", params: { threadId: "source-thread" } });
      expect(pool.getKnownThreadAccount("source-thread")?.id).toBe("account-c");
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("keeps a moved thread on its new account when the old account still lists it", async () => {
    class ListingBridge extends FakeCodexBridge {
      constructor(private readonly ids: string[]) { super(); }
      override async request(method: string, params?: unknown): Promise<unknown> {
        if (method === "thread/list") { this.requests.push({ method, params }); return { data: this.ids.map(id => ({ id })), nextCursor: null }; }
        return super.request(method, params);
      }
    }
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codex-moved-thread-list-"));
    const homes = ["account-a", "account-b"].map(id => path.join(temporary, id));
    homes.forEach(home => fs.mkdirSync(home));
    try {
      let index = 0;
      const pool = new AccountPoolBridge({
        accounts: homes.map((codexHome, position) => ({ id: `account-${String.fromCharCode(97 + position)}`, label: `Account ${position + 1}`, codexHome })),
        stateFile: "state.json"
      }, temporary, () => new ListingBridge(index++ === 0 ? ["moved-thread", "old-only"] : ["moved-thread", "new-only"]) as unknown as CodexBridge);
      pool.assignThreadsToAccount(["moved-thread"], "account-b");
      await pool.request("thread/list", { limit: 10 });
      expect(pool.getKnownThreadAccount("moved-thread")?.id).toBe("account-b");
      expect(pool.getKnownThreadAccount("old-only")?.id).toBe("account-a");
      expect(pool.getKnownThreadAccount("new-only")?.id).toBe("account-b");
      pool.assignThreadsToAccount(["moved-thread"], "account-a");
      await pool.request("thread/list", { limit: 10 });
      expect(pool.getKnownThreadAccount("moved-thread")?.id).toBe("account-a");
      pool.stop();
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  });
});
