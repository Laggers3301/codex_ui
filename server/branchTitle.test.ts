import { describe, expect, it } from "vitest";
import { branchTitle } from "./routes.js";

describe("branch title", () => {
  it("keeps the source name without an account suffix (the account tag tells branches apart)", () => {
    expect(branchTitle("name", "260803", "260901")).toBe("name");
    expect(branchTitle("name", "Account B", "Account A")).toBe("name");
    expect(branchTitle("name", null, null)).toBe("name");
  });

  it("drops an account suffix or branch marker left by older branches", () => {
    expect(branchTitle("name - 0901", "260803", "260901")).toBe("name");
    expect(branchTitle("name - 260901", "260803", "260901")).toBe("name");
    expect(branchTitle("name - 0803", "260803", "260901")).toBe("name");
    expect(branchTitle("name - ReClaude", "260803", "260901")).toBe("name");
    expect(branchTitle("name · 分支", "260803", "260901")).toBe("name");
  });

  it("keeps a suffix that is not an account label", () => {
    expect(branchTitle("Model - 2026", "260803", "260901")).toBe("Model - 2026");
    expect(branchTitle(" - 0901", "260803", "260901")).toBe("- 0901");
  });
});
