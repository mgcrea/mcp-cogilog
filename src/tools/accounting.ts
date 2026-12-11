import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { CogilogDb } from "#/db";
import {
  cents,
  fiscalYears,
  likeEscape,
  periodShape,
  resolvePeriod,
  Where,
  wrap,
} from "#/tools/util";

/**
 * Entry line `type` values seen in COGILOG data: 0 ordinary entry, 2 opening
 * (À-Nouveaux, "Report exercice précédent"), 1 depreciation posted by COGILOG
 * Immos ("Dot. amt."), 4 VAT return posted by COGILOG TVA.
 */
const LINE_TYPES: Record<number, string> = {
  0: "entry",
  1: "depreciation",
  2: "opening",
  4: "vat-return",
};

type LineRow = {
  id: number;
  date: string;
  journal: string;
  entry: number;
  line: number;
  piece: string | null;
  account: string;
  account_name: string | null;
  label: string | null;
  debit: number;
  credit: number;
  lettrage: string | null;
  pointage: string | null;
  echeance: string | null;
  type: number;
  reference: string | null;
};

const formatLine = (r: LineRow) => ({
  id: r.id,
  date: r.date,
  journal: r.journal,
  entry: r.entry,
  line: r.line,
  piece: r.piece || undefined,
  account: r.account,
  accountName: r.account_name ?? undefined,
  label: r.label || undefined,
  debit: cents(r.debit),
  credit: cents(r.credit),
  lettrage: r.lettrage || undefined,
  pointage: r.pointage || undefined,
  dueDate: r.echeance ?? undefined,
  type: LINE_TYPES[r.type] ?? r.type,
  reference: r.reference || undefined,
});

const lineSelect = (cligne: string, ccompt: string, cjourn: string) => `
  select l.id, l.ladate as date, j.abrev as journal, l.nbecrit as entry, l.nbligne as line, l.piece,
         l.compte as account, c.nom as account_name, l.libelle as label, l.debit, l.credit,
         l.lettrage, l.pointage, l.echeance, l.type, l.reference
    from ${cligne} l
    left join ${cjourn} j on j.id = l.id_cjourn
    left join ${ccompt} c on c.compte = l.compte`;

export const registerAccountingTools = (server: McpServer, db: CogilogDb): void => {
  server.registerTool(
    "cogilog_list_fiscal_years",
    {
      title: "COGILOG: List Fiscal Years",
      description:
        "List the company's fiscal years (exercices) with start and end dates, the lock date " +
        "(dateverrou: entries up to it can no longer be edited in COGILOG) and the number of entry " +
        "lines in each. The first year's start is unknown to COGILOG (null).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const years = await fiscalYears(db);
        const cligne = await db.table("cligne");
        const { rows: counts } = await db.read<{ datefin: string; lines: number }>(
          `select m.datefin, count(l.id) as lines
             from (select datefin, lag(datefin) over (order by datefin) as prev from ${await db.table("mexerc")}) m
             left join ${cligne} l on l.ladate <= m.datefin and (m.prev is null or l.ladate > m.prev)
            group by m.datefin`,
        );
        const byEnd = new Map(counts.map((c) => [c.datefin, c.lines]));
        return years.map((y) => ({
          id: y.id,
          name: y.nom,
          start: y.datedebut,
          end: y.datefin,
          lockedUntil: y.dateverrou ?? undefined,
          lines: byEnd.get(y.datefin) ?? 0,
        }));
      }),
  );

  server.registerTool(
    "cogilog_list_journals",
    {
      title: "COGILOG: List Journals",
      description:
        "List the accounting journals (code such as AC, VE, B1, OD, AN; name; flags) with their line counts.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const cjourn = await db.table("cjourn");
        const cligne = await db.table("cligne");
        const { rows } = await db.read(
          `select j.id, j.abrev as code, j.nom as name, j.desactive as disabled, j.report as opening,
                  count(l.id) as lines, min(l.ladate) as first_date, max(l.ladate) as last_date
             from ${cjourn} j left join ${cligne} l on l.id_cjourn = j.id
            group by j.id order by j.abrev`,
        );
        return rows;
      }),
  );

  server.registerTool(
    "cogilog_list_accounts",
    {
      title: "COGILOG: List Accounts",
      description:
        "List the chart of accounts (plan comptable, 6-digit PCG numbers such as 401000, 512100, 445660). " +
        "Filter by number prefix or by a word in the name.",
      inputSchema: z.object({
        prefix: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Account number prefix, e.g. 6 or 4456."),
        search: z
          .string()
          .min(1)
          .optional()
          .describe("Case-insensitive text to find in the account name."),
        include_disabled: z
          .boolean()
          .optional()
          .describe("Include deactivated accounts. Default false."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ prefix, search, include_disabled }) =>
      wrap(async () => {
        const ccompt = await db.table("ccompt");
        const w = new Where();
        if (prefix) w.add("compte like ?", `${prefix}%`);
        if (search) w.add("nom ilike ?", `%${likeEscape(search)}%`);
        if (!include_disabled) w.add("coalesce(desactive, false) = false");
        const { rows, truncated } = await db.read(
          `select compte as account, nom as name, desactive as disabled, notes, mots_cles as keywords
             from ${ccompt} ${w} order by compte`,
          w.params,
        );
        return { count: rows.length, truncated, accounts: rows };
      }),
  );

  server.registerTool(
    "cogilog_get_balance",
    {
      title: "COGILOG: Get Balance",
      description:
        "Trial balance (balance générale) over a period: total debit, total credit and balance " +
        "(debit − credit) per account, computed from the entry lines. Pass a fiscal year, or dates, or " +
        "both. Opening entries (À-Nouveaux, dated the first day of the year) are included unless " +
        "include_opening is false. Use group_digits to aggregate by account class (1) or sub-class (2, 3).",
      inputSchema: z.object({
        ...periodShape,
        prefix: z
          .union([z.string().regex(/^\d+$/), z.array(z.string().regex(/^\d+$/)).min(1)])
          .optional()
          .describe(
            'Only accounts starting with this prefix (or any of these prefixes), e.g. 6, ["6","7"].',
          ),
        include_opening: z.boolean().optional().describe("Include À-Nouveaux lines. Default true."),
        journal: z
          .string()
          .optional()
          .describe("Only lines of this journal code (AC, VE, B1, OD, AN…)."),
        group_digits: z
          .number()
          .int()
          .min(1)
          .max(6)
          .optional()
          .describe("Aggregate by the first N digits of the account number."),
        include_zero: z
          .boolean()
          .optional()
          .describe("Keep accounts whose balance is zero. Default false."),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) =>
      wrap(async () => {
        const period = await resolvePeriod(db, input);
        const [cligne, ccompt, cjourn, ctotal] = await Promise.all([
          db.table("cligne"),
          db.table("ccompt"),
          db.table("cjourn"),
          db.table("ctotal"),
        ]);
        const w = new Where();
        if (period.from) w.add("l.ladate >= ?::date", period.from);
        if (period.to) w.add("l.ladate <= ?::date", period.to);
        const prefixes = input.prefix === undefined ? [] : [input.prefix].flat();
        if (prefixes.length) {
          w.add(
            `(${prefixes.map(() => "l.compte like ?").join(" or ")})`,
            ...prefixes.map((p) => `${p}%`),
          );
        }
        if (input.include_opening === false) w.add("l.type <> 2");
        if (input.journal)
          w.add("l.id_cjourn = (select id from " + cjourn + " where abrev = ?)", input.journal);
        const key = input.group_digits ? `left(l.compte, ${input.group_digits})` : "l.compte";
        // Names are looked up after grouping: a subquery on the grouped
        // expression inside the GROUP BY query is rejected by PostgreSQL.
        const nameExpr = input.group_digits
          ? `(select nom from ${ctotal} t where t.racine = g.account limit 1)`
          : `(select nom from ${ccompt} c where c.compte = g.account limit 1)`;
        const having = input.include_zero
          ? ""
          : "having round(sum(l.debit - l.credit)::numeric, 2) <> 0";
        const { rows, truncated } = await db.read<{
          account: string;
          name: string | null;
          debit: number;
          credit: number;
        }>(
          `select g.account, ${nameExpr} as name, g.debit, g.credit
             from (select ${key} as account,
                          round(sum(l.debit)::numeric, 2) as debit, round(sum(l.credit)::numeric, 2) as credit
                     from ${cligne} l ${w}
                    group by ${key} ${having}) g
            order by g.account`,
          w.params,
          { maxRows: 5000 },
        );
        const accounts = rows.map((r) => ({
          account: r.account,
          name: r.name ?? undefined,
          debit: cents(r.debit),
          credit: cents(r.credit),
          balance: cents(r.debit - r.credit),
        }));
        const total = accounts.reduce(
          (acc, a) => ({ debit: acc.debit + a.debit, credit: acc.credit + a.credit }),
          { debit: 0, credit: 0 },
        );
        return {
          period,
          totals: {
            debit: cents(total.debit),
            credit: cents(total.credit),
            balance: cents(total.debit - total.credit),
          },
          count: accounts.length,
          truncated,
          accounts,
        };
      }),
  );

  server.registerTool(
    "cogilog_list_entries",
    {
      title: "COGILOG: List Entries",
      description:
        "Search the journal entry lines (écritures), oldest first. Each line carries its entry number " +
        "(`entry`, COGILOG's nbecrit) and line number; all lines of one entry share the date, journal and " +
        "piece. Filter by period, journal, account prefix, piece, label text, amount or lettering. With " +
        "whole_entries, every line of each matching entry is returned and limit counts entries.",
      inputSchema: z.object({
        ...periodShape,
        journal: z.string().optional().describe("Journal code: AC, VE, B1, OD, AN…"),
        account: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Account number or prefix, e.g. 512100 or 401."),
        piece: z
          .string()
          .optional()
          .describe("Piece (document reference), matched case-insensitively as a substring."),
        search: z
          .string()
          .optional()
          .describe("Text to find in the line label (libellé), case-insensitive."),
        amount: z
          .number()
          .optional()
          .describe("Lines whose debit or credit equals this amount (to the cent)."),
        lettering: z
          .enum(["lettered", "unlettered"])
          .optional()
          .describe("Only lettered (lettrage set) or unlettered lines."),
        type: z
          .enum(["entry", "opening", "depreciation", "vat-return"])
          .optional()
          .describe("Only lines of this kind (opening = À-Nouveaux)."),
        whole_entries: z.boolean().optional().describe("Return all lines of each matching entry."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Max lines (or entries). Default 100."),
        offset: z.number().int().min(0).optional().describe("Skip this many lines (or entries)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input) =>
      wrap(async () => {
        const period = await resolvePeriod(db, input);
        const [cligne, ccompt, cjourn] = await Promise.all([
          db.table("cligne"),
          db.table("ccompt"),
          db.table("cjourn"),
        ]);
        const w = new Where();
        if (period.from) w.add("l.ladate >= ?::date", period.from);
        if (period.to) w.add("l.ladate <= ?::date", period.to);
        if (input.journal) w.add("j.abrev = ?", input.journal);
        if (input.account) w.add("l.compte like ?", `${input.account}%`);
        if (input.piece) w.add("l.piece ilike ?", `%${likeEscape(input.piece)}%`);
        if (input.search) w.add("l.libelle ilike ?", `%${likeEscape(input.search)}%`);
        if (input.amount !== undefined) {
          w.add(
            "(abs(l.debit - ?) < 0.005 or abs(l.credit - ?) < 0.005)",
            input.amount,
            input.amount,
          );
        }
        if (input.lettering === "lettered") w.add("coalesce(l.lettrage, '') <> ''");
        if (input.lettering === "unlettered") w.add("coalesce(l.lettrage, '') = ''");
        if (input.type) {
          const code = Number(Object.entries(LINE_TYPES).find(([, v]) => v === input.type)?.[0]);
          w.add("l.type = ?", code);
        }
        const limit = input.limit ?? 100;
        const offset = input.offset ?? 0;
        const base = lineSelect(cligne, ccompt, cjourn);

        if (input.whole_entries) {
          const matching = `select distinct l.nbecrit from ${cligne} l left join ${cjourn} j on j.id = l.id_cjourn ${w}`;
          const { rows: countRows } = await db.read<{ n: number }>(
            `select count(*) as n from (${matching}) m`,
            w.params,
          );
          const lim = w.param(limit);
          const off = w.param(offset);
          const { rows } = await db.read<LineRow>(
            `${base}
              where l.nbecrit in (
                select nbecrit from (${matching}) m
                 order by (select min(ladate) from ${cligne} x where x.nbecrit = m.nbecrit), nbecrit
                 limit ${lim} offset ${off})
              order by l.ladate, l.nbecrit, l.nbligne`,
            w.params,
            { maxRows: 20_000 },
          );
          return { period, matchingEntries: countRows[0]?.n ?? 0, lines: rows.map(formatLine) };
        }

        const { rows: totals } = await db.read<{ n: number; debit: number; credit: number }>(
          `select count(*) as n, round(coalesce(sum(l.debit), 0)::numeric, 2) as debit,
                  round(coalesce(sum(l.credit), 0)::numeric, 2) as credit
             from ${cligne} l left join ${cjourn} j on j.id = l.id_cjourn ${w}`,
          w.params,
        );
        const lim = w.param(limit);
        const off = w.param(offset);
        const { rows } = await db.read<LineRow>(
          `${base} ${w} order by l.ladate, l.nbecrit, l.nbligne limit ${lim} offset ${off}`,
          w.params,
          { maxRows: 1000 },
        );
        const t = totals[0];
        return {
          period,
          matchingLines: t?.n ?? 0,
          totals: { debit: cents(t?.debit), credit: cents(t?.credit) },
          returned: rows.length,
          lines: rows.map(formatLine),
        };
      }),
  );

  server.registerTool(
    "cogilog_get_entry",
    {
      title: "COGILOG: Get Entry",
      description:
        "Get every line of one journal entry by its entry number (`entry` in cogilog_list_entries), or " +
        "every entry with an exact piece reference, with debit/credit totals and whether it balances.",
      inputSchema: z.object({
        entry: z.number().int().optional().describe("Entry number (nbecrit)."),
        piece: z.string().optional().describe("Exact piece reference."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ entry, piece }) =>
      wrap(async () => {
        if (entry === undefined && !piece) throw new Error("Pass `entry` or `piece`.");
        const [cligne, ccompt, cjourn] = await Promise.all([
          db.table("cligne"),
          db.table("ccompt"),
          db.table("cjourn"),
        ]);
        const w = new Where();
        if (entry !== undefined) w.add("l.nbecrit = ?", entry);
        if (piece) w.add("l.piece = ?", piece);
        const { rows } = await db.read<LineRow>(
          `${lineSelect(cligne, ccompt, cjourn)} ${w} order by l.nbecrit, l.nbligne`,
          w.params,
        );
        if (rows.length === 0) throw new Error("No such entry.");
        const groups = new Map<number, LineRow[]>();
        for (const r of rows) groups.set(r.entry, [...(groups.get(r.entry) ?? []), r]);
        return [...groups.entries()].map(([n, lines]) => {
          const debit = cents(lines.reduce((s, l) => s + l.debit, 0));
          const credit = cents(lines.reduce((s, l) => s + l.credit, 0));
          return {
            entry: n,
            dates: [...new Set(lines.map((l) => l.date))],
            journals: [...new Set(lines.map((l) => l.journal))],
            pieces: [...new Set(lines.map((l) => l.piece).filter(Boolean))],
            totals: { debit, credit },
            balanced: debit === credit,
            lines: lines.map(formatLine),
          };
        });
      }),
  );
};
