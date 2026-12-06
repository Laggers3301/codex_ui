import { describe, expect, it } from "vitest";
import { defaultRightPanelWidth } from "./rightPanelWidth";

describe("defaultRightPanelWidth", () => {
  it("keeps 560px on wide viewports", () => {
    expect(defaultRightPanelWidth(1440)).toBe(560);
    expect(defaultRightPanelWidth(2560)).toBe(560);
  });
  it("uses 32vw between 360 and 560px on laptop viewports", () => {
    expect(defaultRightPanelWidth(1272)).toBe(407);
    expect(defaultRightPanelWidth(1366)).toBe(437);
    expect(defaultRightPanelWidth(1000)).toBe(360);
    expect(defaultRightPanelWidth(1439)).toBe(460);
  });
  it("falls back to the wide default for unusable input", () => {
    expect(defaultRightPanelWidth(Number.NaN)).toBe(560);
    expect(defaultRightPanelWidth(0)).toBe(560);
  });
});
