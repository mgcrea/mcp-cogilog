import { z } from "zod";

import type { CogilogDb } from "#/db";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Compact JSON: indentation adds 20-40% to every response and no model needs it. */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
});

export const fail = (message: string, extra?: unknown): ToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({ error: message, ...(extra ? { details: extra } : {}) }),
    },
  ],
  isError: true,
});

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof Error) {
      const pgErr = err as Error & {
        code?: string;
        detail?: string;
        hint?: string;
        position?: string;
      };
      if (pgErr.code && /^[0-9A-Z]{5}$/.test(pgErr.code)) {
        return fail(err.message, {
          sqlstate: pgErr.code,
          ...(pgErr.detail ? { detail: pgErr.detail } : {}),
          ...(pgErr.hint ? { hint: pgErr.hint } : {}),
          ...(pgErr.position ? { position: pgErr.position } : {}),
        });
      }
      return fail(err.message);
    }
    return fail("Unknown error", err);
  }
};

/** COGILOG stores amounts as double precision: round to cents for display and sums. */
export const cents = (n: number | null | undefined): number => Math.round((n ?? 0) * 100) / 100;

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

export const periodShape = {
  fiscal_year: z
    .union([z.number().int(), z.string()])
    .optional()
    .describe(
      'Fiscal year: its year (2025), its name ("Exercice 2025") or its id from cogilog_list_fiscal_years. ' +
        "Sets the period to that year's start and end dates.",
    ),
  from: isoDate
    .optional()
    .describe("Start date, inclusive (YYYY-MM-DD). Overrides the fiscal year's start."),
  to: isoDate
    .optional()
    .describe("End date, inclusive (YYYY-MM-DD). Overrides the fiscal year's end."),
};

export type PeriodInput = { fiscal_year?: number | string; from?: string; to?: string };
export type Period = { from: string | undefined; to: string | undefined; fiscalYear?: string };

type FiscalYearRow = {
  id: number;
  nom: string;
  datedebut: string | null;
  datefin: string;
  dateverrou: string | null;
  report: boolean;
};

/** All fiscal years with their start date (previous year's end + 1 day). */
export const fiscalYears = async (db: CogilogDb): Promise<FiscalYearRow[]> => {
  const t = await db.table("mexerc");
  const { rows } = await db.read<FiscalYearRow>(
    `select id, nom, (lag(datefin) over (order by datefin) + 1) as datedebut, datefin, dateverrou, report
       from ${t} order by datefin`,
  );
  return rows;
};

export const resolvePeriod = async (db: CogilogDb, input: PeriodInput): Promise<Period> => {
  let from = input.from;
  let to = input.to;
  let label: string | undefined;
  if (input.fiscal_year !== undefined) {
    const years = await fiscalYears(db);
    const key = String(input.fiscal_year).trim().toLowerCase();
    const fy =
      years.find((y) => y.nom.toLowerCase() === key) ??
      years.find((y) => y.datefin.startsWith(`${key}-`)) ??
      years.find((y) => String(y.id) === key);
    if (!fy) {
      throw new Error(
        `Unknown fiscal year "${input.fiscal_year}". Known: ${years.map((y) => y.nom).join(", ")}`,
      );
    }
    from ??= fy.datedebut ?? undefined;
    to ??= fy.datefin;
    label = fy.nom;
  }
  return { from, to, ...(label ? { fiscalYear: label } : {}) };
};

/** Collects SQL conditions with numbered placeholders. */
export class Where {
  readonly parts: string[] = [];
  readonly params: (string | number | boolean | null)[] = [];

  add(sql: string, ...values: (string | number | boolean | null)[]): this {
    let text = sql;
    for (const v of values) {
      this.params.push(v);
      text = text.replace("?", `$${this.params.length}`);
    }
    this.parts.push(text);
    return this;
  }

  /** Reserve the next placeholder for a value used outside the WHERE clause (LIMIT, OFFSET). */
  param(value: string | number | boolean | null): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  toString(): string {
    return this.parts.length ? `where ${this.parts.join(" and ")}` : "";
  }
}

/** Escape LIKE wildcards in user input. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
