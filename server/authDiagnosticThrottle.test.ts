import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { authDiagnostic, AuthDiagnosticLog, AuthDiagnosticThrottle } from "./authDiagnostics.js";
import { accountReauthMessage, alertAdminsOfReauth, resetAccountAuthAlertsForTest } from "./accountAuthAlerts.js";
import type { ProjectStore } from "./db.js";

const failure = (code = "token_revoked") => authDiagnostic("260803", "health_verify", "failure", { code });

describe("auth diagnostic backoff (F)", () => {
  it("records repeats after 1 min, 5 min, 30 min and then every 6 h with the suppressed count", () => {
    const throttle = new AuthDiagnosticThrottle();
    const recorded: Array<{ at: number; suppressed?: number }> = [];
    // A failing read every 30 s for two days (the 260803 pattern).
    for (let at = 0; at <= 48 * 3600_000; at += 30_000) {
      const row = throttle.admit(failure(), at);
      if (row) recorded.push({ at, suppressed: row.suppressed });
    }
    expect(recorded.slice(0, 5)).toEqual([
      { at: 0, suppressed: undefined },
      { at: 60_000, suppressed: 1 },
      { at: 360_000, suppressed: 9 },
      { at: 2_160_000, suppressed: 59 },
      { at: 23_760_000, suppressed: 719 }
    ]);
    // 5760 attempts collapse into a dozen rows instead of ~1600 with the old 60 s dedupe.
    expect(recorded.length).toBeLessThanOrEqual(12);
  });

  it("records a change of outcome at once and restarts the schedule; codes and accounts are independent", () => {
    const throttle = new AuthDiagnosticThrottle();
    expect(throttle.admit(failure(), 0)).not.toBeNull();
    expect(throttle.admit(failure(), 10_000)).toBeNull();
    expect(throttle.admit(failure("timeout"), 11_000)).not.toBeNull();
    expect(throttle.admit(authDiagnostic("260707", "health_verify", "failure", { code: "token_revoked" }), 12_000)).not.toBeNull();
    expect(throttle.admit(authDiagnostic("260803", "health_verify", "success"), 13_000)).not.toBeNull();
    const again = throttle.admit(failure(), 14_000);
    expect(again).not.toBeNull();
    expect(again?.suppressed).toBeUndefined();
  });

  it("keeps the suppressed count in the journal and several rotated generations", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-diag-gen-"));
    try {
      const file = path.join(dir, "events.jsonl"), log = new AuthDiagnosticLog(file);
      log.append({ ...failure(), suppressed: 7 });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).suppressed).toBe(7);
      for (let generation = 0; generation < 3; generation++) {
        fs.writeFileSync(file, " ".repeat(1024 * 1024));
        log.append(failure());
      }
      expect([1, 2, 3].map(n => fs.existsSync(`${file}.${n}`))).toEqual([true, true, true]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("administrator alert for a required re-login (F)", () => {
  const store = { listUsers: () => [{ id: "gyj" }, { id: "member" }, { id: "wxr" }] } as unknown as ProjectStore;

  it("pushes once to each administrator and suppresses repeats of the same account and code for 6 h", async () => {
    resetAccountAuthAlertsForTest();
    const sent: Array<{ userId: string; payload: { type: string; threadId: string; title: string } }> = [];
    const send = (async (_store: ProjectStore, userId: string, payload: { type: string; threadId: string; title: string }) => {
      sent.push({ userId, payload });
      return { subscriptions: 1, accepted: 1, failed: 0 };
    }) as never;
    const event = { accountId: "260803", label: "260803", code: "token_revoked" };
    expect(await alertAdminsOfReauth(store, event, { now: 0, send })).toEqual({ admins: 2, accepted: 2 });
    expect(sent.map(entry => entry.userId)).toEqual(["gyj", "wxr"]);
    expect(sent[0].payload).toMatchObject({ type: "account", threadId: "", title: "账号 260803 需要重新登录" });
    expect(await alertAdminsOfReauth(store, event, { now: 3600_000, send })).toEqual({ admins: 0, accepted: 0 });
    expect(await alertAdminsOfReauth(store, { ...event, code: "account_missing" }, { now: 3600_000, send })).toEqual({ admins: 2, accepted: 2 });
    expect(await alertAdminsOfReauth(store, event, { now: 6 * 3600_000 + 1, send })).toEqual({ admins: 2, accepted: 2 });
  });

  it("says whether the login is already dead or only renewal failed", () => {
    expect(accountReauthMessage({ accountId: "a", label: "a", code: "token_revoked" }).body).toContain("登录已失效");
    expect(accountReauthMessage({ accountId: "a", label: "a", code: "refresh_token_reused" }).body).toContain("自动续期已失败");
  });
});
