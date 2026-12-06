import { describe, expect, it } from "vitest";
import { CodexBridge, RestartBackoff } from "./codexBridge.js";

describe("restart backoff policy", () => {
  it("doubles from 1 s to a 60 s cap while the runtime keeps failing", () => {
    const backoff = new RestartBackoff();
    const delays = Array.from({ length: 9 }, (_, index) => backoff.nextDelay(index * 1_000));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  it("starts over only after five minutes of stable running", () => {
    const backoff = new RestartBackoff();
    let now = 0;
    for (const expected of [1_000, 2_000, 4_000]) expect(backoff.nextDelay(now)).toBe(expected);
    backoff.markReady(now);
    now += 4 * 60_000;
    expect(backoff.nextDelay(now)).toBe(8_000);
    backoff.markReady(now);
    now += 5 * 60_000;
    expect(backoff.nextDelay(now)).toBe(1_000);
    expect(backoff.nextDelay(now)).toBe(2_000);
  });
});

describe("CodexBridge automatic restarts", () => {
  const crashingLaunch = {
    command: process.execPath,
    // Reads the initialize request, then exits like a crashing app-server.
    args: ["-e", "process.stdin.once('data', () => process.exit(3))"]
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("backs off between crashes, does not let requests bypass it, and stays stopped", async () => {
    const bridge = new CodexBridge(crashingLaunch);
    let exits = 0;
    bridge.on("status", (status: { state?: string }) => { if (status.state === "exited") exits += 1; });
    bridge.on("errorEvent", () => {});
    try {
      await expect(bridge.start()).rejects.toThrow(/exited while waiting for initialize/);
      await expect.poll(() => exits).toBe(1);
      expect(bridge.lastRestartDelayMs).toBe(1_000);
      expect(bridge.isReady()).toBe(false);

      await expect.poll(() => exits, { timeout: 3_000 }).toBe(2);
      expect(bridge.lastRestartDelayMs).toBe(2_000);

      // Second consecutive crash: a request fails fast instead of spawning.
      await expect(bridge.request("thread/list", {})).rejects.toMatchObject({ code: "runtime_not_connected" });
      await sleep(200);
      expect(exits).toBe(2);

      bridge.stop();
      await sleep(2_300);
      expect(exits).toBe(2);
    } finally {
      bridge.stop();
    }
  });

  it("reports readiness only while an initialized process is running", async () => {
    const bridge = new CodexBridge({
      command: process.execPath,
      args: ["-e", [
        "const rl = require('node:readline').createInterface({ input: process.stdin });",
        "rl.on('line', line => { const m = JSON.parse(line); if (m.id !== undefined) process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n'); });"
      ].join("\n")]
    });
    try {
      expect(bridge.isReady()).toBe(false);
      await bridge.start();
      expect(bridge.isReady()).toBe(true);
      bridge.stop();
      expect(bridge.isReady()).toBe(false);
    } finally {
      bridge.stop();
    }
  });
});
