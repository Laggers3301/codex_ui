import { describe, expect, it } from "vitest";
import { branchTitle } from "./routes.js";

describe("branch title", () => {
  it("appends the target account's short label", () => {
    expect(branchTitle("name", "260803", "260901")).toBe("name - 0803");
    expect(branchTitle("name", "Account B", "Account A")).toBe("name - Account B");
    expect(branchTitle("name", null, null)).toBe("name");
  });

  it("replaces an account suffix or branch marker instead of stacking another one", () => {
    expect(branchTitle("name - 0901", "260803", "260901")).toBe("name - 0803");
    expect(branchTitle("name - 260901", "260803", "260901")).toBe("name - 0803");
    expect(branchTitle("name - 0803", "260803", "260901")).toBe("name - 0803");
    expect(branchTitle("name - ReClaude", "260803", "260901")).toBe("name - 0803");
    expect(branchTitle("name · 分支", "260803", "260901")).toBe("name - 0803");
  });

  it("keeps a suffix that is not an account label", () => {
    expect(branchTitle("Model - 2026", "260803", "260901")).toBe("Model - 2026 - 0803");
    expect(branchTitle(" - 0901", "260803", "260901")).toBe("- 0901 - 0803");
  });

  it("stays within 160 characters, keeping the suffix", () => {
    const title = branchTitle("长".repeat(200), "260803", "260901");
    expect(Array.from(title)).toHaveLength(160);
    expect(title.endsWith(" - 0803")).toBe(true);
  });
});
