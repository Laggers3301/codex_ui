// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripAccountTitleSuffix, threadAccountTag, type ThreadAccountSwitch } from "../shared/threadAccount";
import { AccountSwitchHistory, AccountSwitchNotice, ThreadAccountTagView, knownAccountLabels, mergeAccountSwitches, poolThreadAccount } from "./ThreadAccount";
import { MobileHeader } from "./mobile/MobileHeader";
import { MobileLayerProvider } from "./mobile/MobileLayerProvider";
import type { CodexAccountPool } from "./types";

const at = Date.parse("2026-12-07T02:18:00Z");
const switched: ThreadAccountSwitch = { id: 7, at, turnId: "turn-1", reason: "consecutive_failures", attempt: 4, failures: 4,
  from: threadAccountTag("acct-0831", "260831"), to: threadAccountTag("acct-1125", "261125") };

async function render(node: React.ReactNode): Promise<{ element: HTMLDivElement; unmount: () => Promise<void> }> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => root.render(node));
  return { element, unmount: async () => { await act(async () => root.unmount()); element.remove(); } };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("thread account display", () => {
  it("shows the short label with the full one on hover, and nothing without an account", async () => {
    const { element, unmount } = await render(<><ThreadAccountTagView account={threadAccountTag("acct-0707", "260707")} className="topbarAccountTag" /><ThreadAccountTagView account={null} /></>);
    const tags = element.querySelectorAll(".threadAccountTag");
    expect(tags).toHaveLength(1);
    expect(tags[0].textContent).toBe("0707");
    expect(tags[0].getAttribute("title")).toBe("当前账号：260707");
    expect(tags[0].classList.contains("topbarAccountTag")).toBe(true);
    await unmount();
  });

  it("writes the switch into the timeline and lists every switch in the status popover", async () => {
    const evidence: ThreadAccountSwitch = { ...switched, id: 8, at: at + 60_000, reason: "account_evidence", from: switched.to, to: threadAccountTag("acct-0707", "260707"),
      evidence: { sourceFailureRate: 0.75, sourceSamples: 8, targetFailureRate: 0.2, targetSamples: 5 } };
    const { element, unmount } = await render(<><AccountSwitchNotice entry={switched} /><dl><AccountSwitchHistory account={evidence.to} switches={[switched, evidence]} /></dl></>);
    expect(element.querySelector(".accountSwitchNoticeText")?.textContent).toBe("以下由 261125 继续（260831 连续 4 次容量不足）");
    expect(element.querySelector(".accountSwitchNotice time")?.getAttribute("dateTime")).toBe("2026-12-07T02:18:00.000Z");
    expect(element.querySelector(".accountSwitchNotice")?.getAttribute("role")).toBe("note");
    expect([...element.querySelectorAll("dt")].map(node => node.textContent)).toEqual(["账号", "换号记录"]);
    expect(element.querySelector("dd")?.textContent).toBe("260707");
    const items = [...element.querySelectorAll(".accountSwitchHistory li")].map(node => node.textContent);
    expect(items[0]).toContain("260831 → 261125连续 4 次容量不足");
    expect(items[1]).toContain("261125 → 260707近 15 分钟该模型容量失败率 75%，260707 为 20%");
    await unmount();
  });

  it("shows the account in the phone header next to the title", async () => {
    const { element, unmount } = await render(<MobileLayerProvider enabled={false}><MobileHeader title="重构计费模块" account={threadAccountTag("acct-0707", "260707")} scope="u:t" sidebarOpen={false} workspaceOpen={false}
      onSidebar={() => {}} onWorkspace={() => {}} controls={null} openRequest={0} onOptionsClose={() => {}} /></MobileLayerProvider>);
    expect(element.querySelector(".mobileUiTitle")?.textContent).toBe("重构计费模块0707");
    await unmount();
  });

  it("merges pushed switches with the loaded ones and collects the labels a title suffix may name", () => {
    const later = { ...switched, id: 9, at: at + 1 };
    expect(mergeAccountSwitches([later, switched], [switched], undefined).map(entry => entry.id)).toEqual([7, 9]);
    const pool = { strategy: "highest-remaining-sticky-thread", currentThreadAccountId: "acct-0707", currentThreadAccountLabel: "260707", updatedAt: "",
      accounts: [{ label: "260803" }, { label: "火山方舟" }] } as unknown as CodexAccountPool;
    expect(poolThreadAccount(pool)).toEqual({ id: "acct-0707", label: "260707", shortLabel: "0707" });
    expect(poolThreadAccount(null)).toBeNull();
    const labels = knownAccountLabels(pool, [{ account: threadAccountTag("x", "260707"), accountSwitches: [switched] }, {}]);
    expect(labels.sort()).toEqual(["260707", "260803", "260831", "261125", "火山方舟"].sort());
    expect(stripAccountTitleSuffix("任务 - 0803", labels)).toBe("任务");
    expect(stripAccountTitleSuffix("任务 - ReClaude", labels)).toBe("任务");
    expect(stripAccountTitleSuffix("Model - 2026", labels)).toBe("Model - 2026");
  });
});
