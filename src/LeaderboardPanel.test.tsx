import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { LeaderboardPanel, leaderboardPercent, leaderboardPersonName } from "./LeaderboardPanel";
import type { CodexLeaderboard } from "./types";

describe("compact real-name leaderboard", () => {
  it("shows only the person's name and pool quota until their row is opened", () => {
    const board = { currentCycle: { users: [{ userId: "wxr", totalTokens: 125000, poolQuotaPercent: 3.25,
      models: [{ model: "gpt-6.1-sol", totalTokens: 125000 }] }] }, lifetime: { users: [] } } as unknown as CodexLeaderboard;
    const html = renderToStaticMarkup(<LeaderboardPanel leaderboard={board} />);
    expect(html).toContain("王旭然");
    expect(html).toContain("3.25%");
    expect(html).not.toContain("125000");
    expect(html).not.toContain("gpt-6.1-sol");
    expect(html).toContain("查看王旭然的模型及额度明细");
  });
  it("marks unresolved names rather than assigning a colleague by a partial abbreviation", () => {
    expect(leaderboardPersonName({ userId: "ljt" })).toBe("待核实（ljt）");
    expect(leaderboardPersonName({ userId: "wqm" })).toBe("吴启蒙");
    expect(leaderboardPersonName({ userId: "lgy" })).toBe("陆冠宇");
  });
  it("prefers newly recorded names, including corrections to the older roster", () => {
    expect(leaderboardPersonName({ userId: "newuser", displayName: "新用户" })).toBe("新用户");
    expect(leaderboardPersonName({ userId: "wxr", displayName: "用户确认姓名" })).toBe("用户确认姓名");
    expect(leaderboardPersonName({ userId: "wxr", displayName: " " })).toBe("王旭然");
  });
  it("renders the current and lifetime boards together using their own users and the same row layout", () => {
    const board = { currentCycle: { users: [{ userId: "wxr", totalTokens: 100, poolQuotaPercent: 2, models: [] }] },
      lifetime: { users: [{ userId: "wqm", totalTokens: 500, poolQuotaPercent: null, models: [] }] } } as unknown as CodexLeaderboard;
    const html = renderToStaticMarkup(<LeaderboardPanel leaderboard={board} />);
    expect(html).toContain('class="leaderboardPanels"');
    expect(html).toContain('data-leaderboard-period="currentCycle"');
    expect(html).toContain('data-leaderboard-period="lifetime"');
    expect(html).toContain("当前周期");
    expect(html).toContain("总榜");
    expect(html).toContain("王旭然");
    expect(html).toContain("吴启蒙");
    expect(html.match(/class="leaderboardPersonRow"/g)).toHaveLength(2);
  });
  it("does not label unknown quota as zero consumption", () => {
    expect(leaderboardPercent(null)).toBe("—");
    expect(leaderboardPercent(0)).toBe("0%");
    expect(leaderboardPercent(325.7)).toBe("325.7%");
  });
});
