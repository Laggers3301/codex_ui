import { describe, expect, it } from "vitest";
import { boundCodexMigration, sanitizeTransferText } from "./runtimeHistoryTransfer.js";

describe("migration size bounds", () => {
  it("strips base64 images and caps long messages", () => {
    const img = `[历史工具结果，仅供参考]\n[{"type":"image","source":{"type":"base64","data":"${"A".repeat(5000)}"}}]`;
    expect(sanitizeTransferText(img)).toContain('"data":"[图片已省略]"');
    expect(sanitizeTransferText("x data:image/png;base64," + "B".repeat(400))).toBe("x [图片已省略]");
    expect(sanitizeTransferText("y".repeat(50_000)).length).toBeLessThan(40_100);
  });
  it("keeps recent messages within budget and indexes earlier prompts", () => {
    const msgs = Array.from({ length: 50 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `msg${i} ` + "z".repeat(1000) }));
    const out = boundCodexMigration(msgs, "源会话", 2_700);
    expect(out[0].text).toContain("迁移说明");
    expect(out[0].text).toContain("源会话");
    expect(out.at(-1)!.text.startsWith("msg49")).toBe(true);
    expect(out.length).toBeLessThan(15);
    expect(boundCodexMigration(msgs.slice(0, 3), "s", 2_700)).toHaveLength(3);
  });
});
