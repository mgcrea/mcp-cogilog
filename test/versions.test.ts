import { describe, expect, it } from "vitest";

import { compareVersions } from "#/engine/versions";

describe("compareVersions", () => {
  it("compares COGILOG app and engine versions numerically", () => {
    expect(compareVersions("26.09", "26.05")).toBe(1);
    expect(compareVersions("26.05.2", "26.12.1")).toBe(-1);
    expect(compareVersions("2026.10", "2026.4")).toBe(1);
    expect(compareVersions("17.12", "17.12")).toBe(0);
    expect(compareVersions("26.3", "26.03")).toBe(0);
    expect(compareVersions("26", "26.0.1")).toBe(-1);
  });
});
