import { describe, expect, it } from "vitest";

import { lockProblem, nextLetteringCode, normalizeLines } from "#/entries";

describe("normalizeLines", () => {
  it("converts to cents and fills labels", () => {
    const lines = normalizeLines(
      [
        { account: "626200", debit: 10.1 },
        { account: "401000", credit: 10.1, label: "Free" },
      ],
      "Internet",
    );
    expect(lines).toEqual([
      { account: "626200", label: "Internet", debit: 1010, credit: 0, dueDate: null },
      { account: "401000", label: "Free", debit: 0, credit: 1010, dueDate: null },
    ]);
  });

  it("balances in cents despite float noise", () => {
    expect(() =>
      normalizeLines(
        [
          { account: "606000", debit: 0.1 },
          { account: "606100", debit: 0.2 },
          { account: "401000", credit: 0.3 },
        ],
        "x",
      ),
    ).not.toThrow();
  });

  it("reports every problem at once", () => {
    expect(() =>
      normalizeLines([{ account: "6", debit: 5, credit: 5 }, { account: "401000" }], ""),
    ).toThrow(/both a debit and a credit.*bad account.*no label.*both debit and credit are 0/);
  });

  it("rejects an unbalanced entry and negative amounts", () => {
    expect(() =>
      normalizeLines(
        [
          { account: "512000", debit: 10 },
          { account: "411000", credit: 9.99 },
        ],
        "x",
      ),
    ).toThrow(/not balanced.*gap 0.01/);
    expect(() =>
      normalizeLines(
        [
          { account: "512000", debit: -10 },
          { account: "411000", credit: -10 },
        ],
        "x",
      ),
    ).toThrow(/negative/);
  });
});

describe("lockProblem", () => {
  it("refuses dates on or before the latest lock", () => {
    const locks = { company: ["2009-12-31", null], fiscalYear: null };
    expect(lockProblem("2009-12-31", locks)).toMatch(/locked/);
    expect(lockProblem("2009-06-01", locks)).toMatch(/locked/);
    expect(lockProblem("2010-01-01", locks)).toBeUndefined();
    expect(
      lockProblem("2026-03-01", { company: ["2009-12-31"], fiscalYear: "2026-03-31" }),
    ).toMatch(/2026-03-31/);
    expect(lockProblem("2026-03-01", { company: [], fiscalYear: null })).toBeUndefined();
  });
});

describe("nextLetteringCode", () => {
  it("follows A…Z, AA…", () => {
    expect(nextLetteringCode([])).toBe("A");
    expect(nextLetteringCode(["A", "B"])).toBe("C");
    expect(nextLetteringCode(["Z", "Y"])).toBe("AA");
    expect(nextLetteringCode(["CZ", "Z", "CY"])).toBe("DA");
    expect(nextLetteringCode(["ZZ"])).toBe("AAA");
  });
});
