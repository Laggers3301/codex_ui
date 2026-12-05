import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
vi.mock("./api", () => ({ readUiUpdates: vi.fn(), markUiUpdatesSeen: vi.fn(), createWebMember: vi.fn(), suggestMemberUsername: vi.fn(), listManagedWebMembers: vi.fn(), deleteWebMember: vi.fn() }));
import { MemberCreateButton, MemberCreateDialog } from "./MemberCreate";

describe("member creation entry", () => {
  it("renders the entry only for the five designated logins", () => {
    for (const userId of ["wxr", "gyj", "zqy", "llq", "jyh"]) {
      const html = renderToStaticMarkup(<MemberCreateButton userId={userId} open={false} onClick={() => {}} />);
      expect(html).toContain('aria-label="用户管理"');
      expect(html).toContain('class="v2MenuIcon"');
      expect(html).not.toContain('topbarGlassControl');
    }
    for (const userId of ["", "admin", "lzc", "wm", "王旭然"]) {
      expect(renderToStaticMarkup(<MemberCreateButton userId={userId} open={false} onClick={() => {}} />)).toBe("");
    }
  });
  it("asks for a Chinese name, previews the login and states the default password", () => {
    const html = renderToStaticMarkup(<MemberCreateDialog closing={false} onClose={() => {}} />);
    expect(html).toContain("中文姓名");
    expect(html).toContain("登录账号");
    expect(html).toContain("拼音首字母缩写");
    expect(html).toContain("<strong>ls</strong>");
    expect(html).toContain('role="tab" aria-selected="false"');
    expect(html).toContain("删除用户");
  });
});
