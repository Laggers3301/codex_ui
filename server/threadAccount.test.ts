import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountShortLabel, accountSwitchNoticeText, accountSwitchReasonText, stripAccountTitleSuffix, threadAccountTag } from "../shared/threadAccount.js";
import { ProjectStore } from "./db.js";
import { clientAccountSwitch, withThreadAccount } from "./threadAccountView.js";

describe("account labels and display titles", () => {
  it("shows the last four digits of a six-digit account and other labels as they are", () => {
    expect(accountShortLabel("260707")).toBe("0707");
    expect(accountShortLabel("ReClaude")).toBe("ReClaude");
    expect(accountShortLabel("2607071")).toBe("2607071");
    expect(threadAccountTag("acct-0831", "260831")).toEqual({ id: "acct-0831", label: "260831", shortLabel: "0831" });
    expect(threadAccountTag("ark-pay", null)).toEqual({ id: "ark-pay", label: "ark-pay", shortLabel: "ark-pay" });
  });

  it("drops only a trailing suffix that names a known account", () => {
    const labels = ["260707", "260831", "火山方舟"];
    expect(stripAccountTitleSuffix("重构计费模块 - 0707", labels)).toBe("重构计费模块");
    expect(stripAccountTitleSuffix("重构计费模块 - 260831", labels)).toBe("重构计费模块");
    expect(stripAccountTitleSuffix("重构计费模块 - ReClaude", labels)).toBe("重构计费模块");
    expect(stripAccountTitleSuffix("报告 - 火山方舟", labels)).toBe("报告");
    expect(stripAccountTitleSuffix("Model - 2026", labels)).toBe("Model - 2026");
    expect(stripAccountTitleSuffix("对比 0707 - 0831 两个账号", labels)).toBe("对比 0707 - 0831 两个账号");
    expect(stripAccountTitleSuffix("计划-0707", labels)).toBe("计划-0707");
    expect(stripAccountTitleSuffix(" - 0707", labels)).toBe(" - 0707"); // nothing would be left
    expect(stripAccountTitleSuffix("a - 0707 - 0831", labels)).toBe("a - 0707"); // one suffix only
  });

  it("explains a switch in the timeline and the status panel", () => {
    const base = { id: 1, at: 0, turnId: "turn-1", from: threadAccountTag("a", "260831"), to: threadAccountTag("b", "261125") };
    expect(accountSwitchNoticeText({ ...base, reason: "consecutive_failures", attempt: 4, failures: 4 })).toBe("以下由 261125 继续（260831 连续 4 次容量不足）");
    const evidence = { ...base, reason: "account_evidence" as const, attempt: 2, evidence: { sourceFailureRate: 0.75, sourceSamples: 8, targetFailureRate: 0.2, targetSamples: 5 } };
    expect(accountSwitchNoticeText(evidence)).toBe("以下由 261125 继续（260831 近 15 分钟该模型容量失败率 75%，261125 为 20%）");
    expect(accountSwitchReasonText({ ...base, reason: "account_evidence" })).toBe("近 15 分钟该模型在此账号上容量失败明显偏多");
  });
});

describe("thread account payloads", () => {
  let directory: string;
  let store: ProjectStore;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "thread-account-"));
    store = new ProjectStore(path.join(directory, "store.sqlite"));
  });
  afterEach(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  it("persists switches and returns them oldest first, per thread and limited", () => {
    const at = Date.parse("2026-12-07T02:18:00Z");
    store.recordThreadAccountSwitch({ threadId: "t1", userId: "u", at, fromAccountId: "a", fromLabel: "260831", toAccountId: "b", toLabel: "261125",
      reason: "consecutive_failures", turnId: "turn-1", detail: { model: "gpt-6.1-sol", attempt: 4, failures: 4 } });
    store.recordThreadAccountSwitch({ threadId: "t1", userId: "u", at: at + 60_000, fromAccountId: "b", fromLabel: "261125", toAccountId: "c", toLabel: null,
      reason: "account_evidence", turnId: "turn-9", detail: { attempt: 2, evidence: { sourceFailureRate: 0.8, sourceSamples: 10, targetFailureRate: 0.1, targetSamples: 10 } } });
    store.recordThreadAccountSwitch({ threadId: "t2", userId: "u", at, fromAccountId: "a", fromLabel: null, toAccountId: "c", toLabel: null,
      reason: "consecutive_failures", turnId: null, detail: {} });
    expect(store.threadAccountSwitches("t1").map(entry => entry.toAccountId)).toEqual(["b", "c"]);
    expect(store.threadAccountSwitches("t1", 1).map(entry => entry.toAccountId)).toEqual(["c"]);
    const many = store.threadAccountSwitchesFor(["t1", "t2", "t3"], 1);
    expect([...many.keys()].sort()).toEqual(["t1", "t2"]);
    expect(many.get("t1")!.map(entry => entry.toAccountId)).toEqual(["c"]);
    expect([...store.accountsLeftSince("t1", at + 1)]).toEqual(["b"]);
    expect([...store.accountsLeftSince("t1", at)].sort()).toEqual(["a", "b"]);

    const [first, second] = store.threadAccountSwitches("t1").map(clientAccountSwitch);
    expect(first).toEqual({ id: expect.any(Number), at, turnId: "turn-1", reason: "consecutive_failures", attempt: 4, failures: 4,
      from: { id: "a", label: "260831", shortLabel: "0831" }, to: { id: "b", label: "261125", shortLabel: "1125" } });
    expect(second).toMatchObject({ reason: "account_evidence", to: { id: "c", label: "c", shortLabel: "c" }, evidence: { sourceFailureRate: 0.8, targetSamples: 10 } });
  });

  it("adds the current account, and the switches only when there are any", () => {
    const lookup = {
      account: (threadId: string) => threadId === "t1" ? threadAccountTag("b", "261125") : null,
      switches: (threadIds: readonly string[]) => new Map(threadIds.includes("t1") ? [["t1", [clientAccountSwitch({ id: 1, threadId: "t1", userId: "u", at: 1,
        fromAccountId: "a", fromLabel: "260831", toAccountId: "b", toLabel: "261125", reason: "consecutive_failures", turnId: "turn-1", detail: {} })]]] : [])
    };
    expect(withThreadAccount({ id: "t1" }, "t1", lookup)).toMatchObject({ id: "t1", account: { shortLabel: "1125" }, accountSwitches: [{ id: 1 }] });
    expect(withThreadAccount({ id: "t2" }, "t2", lookup)).toEqual({ id: "t2", account: null });
    expect(withThreadAccount({ id: "t2" }, "t2", undefined)).toEqual({ id: "t2" });
  });
});
