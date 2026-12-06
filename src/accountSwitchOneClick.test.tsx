// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountSwitchOfferBanner, AccountSwitchReceiptBanner } from "./AccountSwitchNotice";
import { classifyProviderFailure } from "./providerFailure";
import { accountSwitchReasonForAppError, accountSwitchReasonForFailure, pickAlternateAccount, routingBlockedLabel, withoutRefusedStart, type AccountSwitchOffer } from "./switchAccountContinue";
import type { CodexAccountPool, CodexAccountPoolAccount } from "./types";

afterEach(() => { document.body.innerHTML = ""; vi.unstubAllGlobals(); vi.useRealTimers(); });

const offer: AccountSwitchOffer = {
  threadId: "t", projectId: "p", reason: "reauth", failedTurnId: null, prompt: "继续", visiblePrompt: "继续",
  message: "账号 260803 登录已失效，可一键换到其他账号继续（保留上下文）。"
};

async function render(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, root };
}

describe("one-click account switch (E)", () => {
  it("recognises the pool refusals and GPT login/allowance failures, not other providers", () => {
    expect(accountSwitchReasonForAppError({ code: "account_reauth_required" })).toBe("reauth");
    expect(accountSwitchReasonForAppError({ code: "account_quota_exhausted" })).toBe("quota");
    expect(accountSwitchReasonForAppError({ code: "account_routing_paused" })).toBeNull();
    const usage = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" };
    expect(accountSwitchReasonForFailure(classifyProviderFailure("gpt-6.2-sol", usage))).toBe("quota");
    expect(accountSwitchReasonForFailure(classifyProviderFailure("gpt-6.2-sol", { message: "unexpected status 401 Unauthorized", httpStatusCode: 401 }))).toBe("reauth");
    expect(accountSwitchReasonForFailure(classifyProviderFailure("kimi-k2", usage))).toBeNull();
    expect(accountSwitchReasonForFailure(classifyProviderFailure("gpt-6.2-sol", { message: "Selected model is at capacity" }))).toBeNull();
  });

  it("never picks an account the server marked as needing a login or out of allowance", () => {
    const account = (id: string, extra: Partial<CodexAccountPoolAccount> = {}) => ({
      id, label: id, kind: "codex-account", health: "ready", selectedForNewThreads: false, assignedThreadCount: 0, activeRequests: 0,
      lastError: null, lastCheckedAt: null, quota: { rateLimits: { primary: { usedPercent: 10 } } }, ...extra
    }) as unknown as CodexAccountPoolAccount;
    const pool = { strategy: "highest-remaining-sticky-thread", currentThreadAccountId: "260803", updatedAt: "", accounts: [
      account("260803"), account("260901", { routingBlocked: true, routingBlockedReason: "quota_exhausted" }), account("260707", { quota: { rateLimits: { primary: { usedPercent: 40 } } } } as never)
    ] } as CodexAccountPool;
    expect(pickAlternateAccount(pool, "260803")?.id).toBe("260707");
    expect(routingBlockedLabel({ routingBlockedReason: "reauth" }, "已暂停分配")).toBe("需重新登录，不接新会话");
    expect(routingBlockedLabel({ routingBlockedReason: null }, "已暂停分配")).toBe("已暂停分配");
  });

  it("lets the switch banner replace only the recovery notice of a refused start", () => {
    const refused = { threadId: "t", error: { code: "account_reauth_required" }, job: null };
    const interrupted = { ...refused, interruption: { turnId: "u", source: "provider", unresolvedTools: [] } };
    expect(withoutRefusedStart(refused, true)).toBeUndefined();
    expect(withoutRefusedStart(refused, false)).toBe(refused);
    expect(withoutRefusedStart(interrupted, true)).toBe(interrupted);
  });

  it("puts the action on the error itself and a reversible receipt in the branch", async () => {
    const onSwitch = vi.fn(), onDismiss = vi.fn();
    const { host, root } = await render(<AccountSwitchOfferBanner offer={offer} busy={false} onSwitch={onSwitch} onDismiss={onDismiss} />);
    try {
      expect(host.textContent).toContain("登录已失效");
      const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "换号继续（保留上下文）");
      await act(async () => button!.click());
      expect(onSwitch).toHaveBeenCalledTimes(1);
      await act(async () => root.render(<AccountSwitchOfferBanner offer={offer} busy onSwitch={onSwitch} onDismiss={onDismiss} />));
      expect(host.querySelector<HTMLButtonElement>(".accountSwitchPrimary")?.disabled).toBe(true);

      const onUndo = vi.fn(), onViewSource = vi.fn();
      await act(async () => root.render(<AccountSwitchReceiptBanner busy={false} onUndo={onUndo} onViewSource={onViewSource} onDismiss={onDismiss}
        receipt={{ sourceThreadId: "t", branchThreadId: "b", projectId: "p", sourceLabel: "260803", targetLabel: "260707", prompt: "继续", resent: true }} />));
      expect(host.textContent).toContain("已换到账号 260707 继续");
      expect(host.textContent).toContain("失败的提问已在新账号重新发送");
      for (const label of ["查看原会话", "撤销"]) await act(async () => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label)!.click());
      expect(onViewSource).toHaveBeenCalledTimes(1);
      expect(onUndo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });
});
