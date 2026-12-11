/**
 * Pure rules for writing journal entries into COGILOG's `cligne` table.
 * COGILOG enforces none of this in the database (no constraint, no trigger):
 * the apps do it, so a direct write must do it too.
 */

export type LineInput = {
  account: string;
  label?: string | undefined;
  debit?: number | undefined;
  credit?: number | undefined;
  due_date?: string | undefined;
};

export type NormalizedLine = {
  account: string;
  label: string;
  /** Integer cents. */
  debit: number;
  credit: number;
  dueDate: string | null;
};

/** Round to integer cents, rejecting values that are not amounts. */
export const toCents = (n: number | undefined, what: string): number => {
  const v = n ?? 0;
  if (!Number.isFinite(v)) throw new Error(`${what}: not a number`);
  if (v < 0) throw new Error(`${what}: negative amount (${v}); put it on the other side`);
  return Math.round(v * 100);
};

/** Validate and normalize the lines of one entry; throws with every problem found. */
export const normalizeLines = (lines: LineInput[], defaultLabel: string): NormalizedLine[] => {
  const problems: string[] = [];
  if (lines.length < 2) problems.push("an entry needs at least 2 lines");
  const out = lines.map((l, i) => {
    const n = i + 1;
    const debit = toCents(l.debit, `line ${n} debit`);
    const credit = toCents(l.credit, `line ${n} credit`);
    if (debit === 0 && credit === 0) problems.push(`line ${n}: both debit and credit are 0`);
    if (debit !== 0 && credit !== 0) problems.push(`line ${n}: has both a debit and a credit`);
    const account = l.account.trim();
    if (!/^[0-9A-Z]{3,}$/i.test(account))
      problems.push(`line ${n}: bad account number "${l.account}"`);
    const label = (l.label ?? defaultLabel).trim();
    if (!label) problems.push(`line ${n}: no label (give the entry a label or each line one)`);
    return { account: account.toUpperCase(), label, debit, credit, dueDate: l.due_date ?? null };
  });
  const d = out.reduce((s, l) => s + l.debit, 0);
  const c = out.reduce((s, l) => s + l.credit, 0);
  if (d !== c)
    problems.push(`not balanced: debit ${d / 100} ≠ credit ${c / 100} (gap ${(d - c) / 100})`);
  if (problems.length) throw new Error(problems.join("; "));
  return out;
};

/** The lock that applies to a date: the company lock date and the fiscal year's own lock date. */
export const lockProblem = (
  date: string,
  locks: { company: (string | null)[]; fiscalYear: string | null },
): string | undefined => {
  const all = [...locks.company, locks.fiscalYear].filter((d): d is string => Boolean(d));
  const latest = all.toSorted().at(-1);
  if (latest && date <= latest)
    return `${date} is locked (entries up to ${latest} can no longer be changed)`;
  return undefined;
};

/** COGILOG lettering codes run A…Z, AA…ZZ, AAA… per account. */
export const nextLetteringCode = (existing: string[]): string => {
  const codes = existing.filter((c) => /^[A-Z]+$/.test(c));
  if (codes.length === 0) return "A";
  const last = codes.toSorted((a, b) => a.length - b.length || a.localeCompare(b)).at(-1) ?? "A";
  const chars = [...last];
  let i = chars.length - 1;
  while (i >= 0) {
    if (chars[i] !== "Z") {
      chars[i] = String.fromCharCode((chars[i] ?? "A").charCodeAt(0) + 1);
      return chars.join("");
    }
    chars[i] = "A";
    i--;
  }
  return `A${chars.join("")}`;
};

/** Line types COGILOG generates itself; it regenerates them, so hand edits are refused by default. */
export const GENERATED_TYPES: Record<number, string> = {
  1: "depreciation posted by COGILOG Immos",
  2: "opening (À-Nouveaux) generated at year end",
  4: "VAT return posted by COGILOG TVA",
};
