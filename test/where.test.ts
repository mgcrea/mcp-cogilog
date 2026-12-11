import { describe, expect, it } from "vitest";

import { likeEscape, Where } from "#/tools/util";

describe("Where", () => {
  it("numbers placeholders across conditions and extra params", () => {
    const w = new Where();
    w.add("a = ?", 1).add("(b like ? or c like ?)", "x%", "y%").add("d is null");
    const lim = w.param(10);
    expect(String(w)).toBe("where a = $1 and (b like $2 or c like $3) and d is null");
    expect(lim).toBe("$4");
    expect(w.params).toEqual([1, "x%", "y%", 10]);
  });

  it("is empty without conditions", () => {
    expect(String(new Where())).toBe("");
  });

  it("escapes LIKE wildcards", () => {
    expect(likeEscape("50%_off\\")).toBe("50\\%\\_off\\\\");
  });
});
