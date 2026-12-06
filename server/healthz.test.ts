import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AccountPoolBridge } from "./accountPoolBridge.js";
import type { CodexBridge } from "./codexBridge.js";
import { ProjectStore } from "./db.js";
import { bridgeRuntimeReady, checkHealth, measureEventLoopDelay, registerHealthzRoute, type HealthProbe } from "./healthz.js";

const healthy: HealthProbe = { database: () => {}, runtimeReady: () => true };
const fast = async () => 1;

describe("health checks", () => {
  it("names the first failing check", async () => {
    expect(await checkHealth(healthy, { measure: fast })).toBeNull();
    expect(await checkHealth({ ...healthy, database: () => { throw new Error("SQLITE_CORRUPT"); } }, { measure: fast })).toBe("database");
    expect(await checkHealth(healthy, { measure: async () => 2_500 })).toBe("event-loop");
    expect(await checkHealth(healthy, { measure: async () => 2_000 })).toBeNull();
    expect(await checkHealth({ ...healthy, runtimeReady: () => false }, { measure: fast })).toBe("runtime");
    expect(await checkHealth({ ...healthy, runtimeReady: () => { throw new Error("x"); } }, { measure: fast })).toBe("runtime");
  });

  it("measures event-loop delay with a setImmediate round trip", async () => {
    const pending = measureEventLoopDelay();
    const until = performance.now() + 60;
    while (performance.now() < until) { /* keep the loop busy */ }
    expect(await pending).toBeGreaterThanOrEqual(55);
  });

  it("runs SELECT 1 against the project store", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "healthz-store-"));
    const store = new ProjectStore(path.join(dir, "codex-web.sqlite"));
    try {
      expect(() => store.ping()).not.toThrow();
      store.close();
      expect(() => store.ping()).toThrow();
    } finally {
      try { store.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /healthz", () => {
  it("answers 200 ok or 503 without any detail", async () => {
    let state: HealthProbe = healthy;
    const app = Fastify();
    registerHealthzRoute(app, { database: () => state.database(), runtimeReady: () => state.runtimeReady() }, { measure: fast });
    try {
      const ok = await app.inject({ method: "GET", url: "/healthz" });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toBe("ok");
      expect(ok.headers["cache-control"]).toBe("no-store");
      expect((await app.inject({ method: "HEAD", url: "/healthz" })).statusCode).toBe(200);
      state = { database: () => { throw new Error("/secret/path/codex-web.sqlite is locked"); }, runtimeReady: () => true };
      const down = await app.inject({ method: "GET", url: "/healthz" });
      expect(down.statusCode).toBe(503);
      expect(down.body).toBe("unavailable");
      state = { ...healthy, runtimeReady: () => false };
      expect((await app.inject({ method: "GET", url: "/healthz" })).body).toBe("unavailable");
    } finally {
      await app.close();
    }
  });
});

class FakeRuntime extends EventEmitter {
  running = true;
  isReady(): boolean { return this.running; }
  async start(): Promise<void> {}
  stop(): void {}
  async stopAndWait(): Promise<void> {}
  getPendingServerRequests(): [] { return []; }
  async request(): Promise<unknown> { return {}; }
}

describe("runtime readiness", () => {
  it("needs an account with ready health and an initialized runtime process", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "healthz-pool-"));
    for (const id of ["a", "b"]) fs.mkdirSync(path.join(dir, id));
    const runtimes = [new FakeRuntime(), new FakeRuntime()];
    let created = 0;
    const pool = new AccountPoolBridge({
      accounts: [{ id: "a", label: "a", codexHome: path.join(dir, "a") }, { id: "b", label: "b", codexHome: path.join(dir, "b") }],
      stateFile: "state.json"
    } as any, dir, () => runtimes[created++] as unknown as CodexBridge);
    try {
      expect(bridgeRuntimeReady(pool)).toBe(false); // both still starting
      runtimes[1].emit("status", { state: "ready" });
      expect(bridgeRuntimeReady(pool)).toBe(true);
      runtimes[1].running = false;
      expect(bridgeRuntimeReady(pool)).toBe(false);
      runtimes[1].running = true;
      runtimes[1].emit("status", { state: "exited", code: 1 });
      expect(bridgeRuntimeReady(pool)).toBe(false);
      runtimes[0].emit("status", { state: "ready" });
      expect(bridgeRuntimeReady(pool)).toBe(true);
    } finally {
      pool.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses isReady() of a single runtime bridge", () => {
    expect(bridgeRuntimeReady({ isReady: () => true })).toBe(true);
    expect(bridgeRuntimeReady({ isReady: () => false })).toBe(false);
    expect(bridgeRuntimeReady({})).toBe(false);
  });
});
