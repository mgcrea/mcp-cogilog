import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { CogilogDb, TxQuery } from "#/db";
import {
  GENERATED_TYPES,
  lockProblem,
  nextLetteringCode,
  normalizeLines,
  type NormalizedLine,
} from "#/entries";
import { cents, isoDate, wrap } from "#/tools/util";
import { prepareWrite } from "#/tools/write-guard";

/** COGILOG user the lines are recorded under (utilisateur 1, the file's owner), as sync-cogilog does. */
const USER_ID = 1;

type Tables = { cligne: string; ccompt: string; cjourn: string; mexerc: string; company: number };

const tables = async (db: CogilogDb): Promise<Tables> => {
  const [cligne, ccompt, cjourn, mexerc] = await Promise.all([
    db.table("cligne"),
    db.table("ccompt"),
    db.table("cjourn"),
    db.table("mexerc"),
  ]);
  return { cligne, ccompt, cjourn, mexerc, company: Number(await db.dossier()) };
};

/** The date must fall in a fiscal year and after every lock date (company and fiscal year). */
const checkDate = async (q: TxQuery, t: Tables, date: string): Promise<void> => {
  const { rows: company } = await q<{
    verroucompta: string | null;
    verroucomptadef: string | null;
  }>("select verroucompta, verroucomptadef from entreprise where id = $1", [t.company]);
  const { rows: fy } = await q<{ nom: string; dateverrou: string | null; prev: string | null }>(
    `select nom, dateverrou, prev from (
       select nom, datefin, dateverrou, lag(datefin) over (order by datefin) as prev from ${t.mexerc}
     ) m where datefin >= $1::date order by datefin limit 1`,
    [date],
  );
  const year = fy[0];
  if (!year || !year.prev || date <= year.prev) {
    throw new Error(`${date} is not in any fiscal year (see cogilog_list_fiscal_years).`);
  }
  const problem = lockProblem(date, {
    company: [company[0]?.verroucompta ?? null, company[0]?.verroucomptadef ?? null],
    fiscalYear: year.dateverrou,
  });
  if (problem) throw new Error(problem);
};

const journalId = async (q: TxQuery, t: Tables, code: string): Promise<number> => {
  const { rows } = await q<{ id: number; desactive: boolean | null }>(
    `select id, desactive from ${t.cjourn} where abrev = $1`,
    [code.toUpperCase()],
  );
  const j = rows[0];
  if (!j) throw new Error(`Unknown journal ${code} (see cogilog_list_journals).`);
  if (j.desactive) throw new Error(`Journal ${code} is deactivated.`);
  return j.id;
};

/** Every account must exist and be active; `newAccounts` creates the missing ones. */
const checkAccounts = async (
  q: TxQuery,
  t: Tables,
  accounts: string[],
  newAccounts: { account: string; name: string }[],
): Promise<string[]> => {
  const wanted = [...new Set(accounts)];
  const { rows } = await q<{ compte: string; desactive: boolean | null }>(
    `select compte, desactive from ${t.ccompt} where compte = any($1::varchar[])`,
    [`{${wanted.join(",")}}`],
  );
  const known = new Map(rows.map((r) => [r.compte, r]));
  const disabled = rows.filter((r) => r.desactive).map((r) => r.compte);
  if (disabled.length) throw new Error(`Deactivated accounts: ${disabled.join(", ")}.`);
  const missing = wanted.filter((a) => !known.has(a));
  const names = new Map(newAccounts.map((n) => [n.account.toUpperCase(), n.name.trim()]));
  const unnamed = missing.filter((a) => !names.get(a));
  if (unnamed.length) {
    throw new Error(
      `Unknown accounts: ${unnamed.join(", ")}. Check the number (cogilog_list_accounts), or pass ` +
        "new_accounts [{account, name}] to create them.",
    );
  }
  for (const account of missing) {
    // Neutral VAT codes, as COGILOG's FEC import and sync-cogilog create them.
    await q(
      `insert into ${t.ccompt}
         (compte, nom, ventecodern, ventecoders, achatcode, tvacodern, tvacodern2, tvacoders,
          typelettrage, id_usersaisie, tssaisie)
       values ($1, $2, 0, 0, 0, 0, 0, 0, 0, $3, now())`,
      [account, names.get(account) ?? account, USER_ID],
    );
  }
  return missing;
};

const nextEntryNumber = async (q: TxQuery, t: Tables): Promise<number> => {
  // Serialize numbering with any other writer for the rest of the transaction.
  await q(`lock table ${t.cligne} in share row exclusive mode`);
  const { rows } = await q<{ n: number | null }>(`select max(nbecrit) as n from ${t.cligne}`);
  return (rows[0]?.n ?? 0) + 1;
};

const insertLines = async (
  q: TxQuery,
  t: Tables,
  e: {
    number: number;
    date: string;
    journalId: number;
    piece: string;
    lines: NormalizedLine[];
    createdAt?: string;
  },
): Promise<void> => {
  let n = 0;
  for (const l of e.lines) {
    n++;
    await q(
      `insert into ${t.cligne}
         (ladate, piece, compte, libelle, echeance, debit, credit, section, lettrage, prelettrage, pointage,
          nbecrit, nbligne, id_cjourn, type, id_usersaisie, tssaisie${e.createdAt ? ", id_usermod, tsmod" : ""})
       values ($1, $2, $3, $4, $5, $6, $7, '', '', '', '', $8, $9, $10, 0, $11, ${e.createdAt ? "$12, $11, now()" : "now()"})`,
      [
        e.date,
        e.piece,
        l.account,
        l.label,
        l.dueDate,
        l.debit / 100,
        l.credit / 100,
        e.number,
        n,
        e.journalId,
        USER_ID,
        ...(e.createdAt ? [e.createdAt] : []),
      ],
    );
  }
};

type ExistingLine = {
  id: number;
  ladate: string;
  piece: string;
  compte: string;
  libelle: string;
  debit: number;
  credit: number;
  lettrage: string | null;
  type: number;
  id_cjourn: number;
  tssaisie: string;
};

const loadEntry = async (q: TxQuery, t: Tables, entry: number): Promise<ExistingLine[]> => {
  const { rows } = await q<ExistingLine>(
    `select id, ladate, piece, compte, libelle, debit, credit, lettrage, type, id_cjourn, tssaisie
       from ${t.cligne} where nbecrit = $1 order by nbligne`,
    [entry],
  );
  if (rows.length === 0) throw new Error(`No entry ${entry}.`);
  return rows;
};

/** Generated or lettered entries are left alone unless forced. */
const guardExisting = (lines: ExistingLine[], force: boolean): void => {
  if (force) return;
  const generated = [...new Set(lines.map((l) => l.type))].filter((ty) => GENERATED_TYPES[ty]);
  if (generated.length) {
    throw new Error(
      `This entry is ${generated.map((ty) => GENERATED_TYPES[ty]).join(", ")}: COGILOG regenerates it, ` +
        "so change it there. Pass force: true to edit it anyway.",
    );
  }
  const lettered = lines.filter((l) => l.lettrage);
  if (lettered.length) {
    throw new Error(
      `Lines ${lettered.map((l) => `${l.compte} (${l.lettrage})`).join(", ")} are lettered: unletter them first ` +
        "(cogilog_set_lettering) or pass force: true.",
    );
  }
};

/** Account balances (debit − credit, euros) over the fiscal year that contains `date`. */
const balances = async (q: TxQuery, t: Tables, accounts: string[], date: string) => {
  const { rows } = await q<{ compte: string; solde: number }>(
    `select l.compte, round(sum(l.debit - l.credit)::numeric, 2) as solde
       from ${t.cligne} l,
            (select coalesce(lag(datefin) over (order by datefin), '1900-01-01'::date) as prev, datefin
               from ${t.mexerc}) fy
      where fy.prev < $1::date and fy.datefin >= $1::date
        and l.ladate > fy.prev and l.ladate <= fy.datefin and l.compte = any($2::varchar[])
      group by l.compte`,
    [date, `{${[...new Set(accounts)].join(",")}}`],
  );
  return new Map(rows.map((r) => [r.compte, Number(r.solde)]));
};

const balanceDiff = (accounts: string[], before: Map<string, number>, after: Map<string, number>) =>
  [...new Set(accounts)].toSorted().map((a) => ({
    account: a,
    before: cents(before.get(a) ?? 0),
    after: cents(after.get(a) ?? 0),
  }));

const readBack = async (q: TxQuery, t: Tables, entry: number) => {
  const { rows } = await q<{
    nbligne: number;
    ladate: string;
    journal: string;
    piece: string;
    compte: string;
    nom: string | null;
    libelle: string;
    debit: number;
    credit: number;
    echeance: string | null;
    lettrage: string | null;
  }>(
    `select l.nbligne, l.ladate, j.abrev as journal, l.piece, l.compte, c.nom, l.libelle, l.debit, l.credit,
            l.echeance, l.lettrage
       from ${t.cligne} l left join ${t.cjourn} j on j.id = l.id_cjourn
       left join ${t.ccompt} c on c.compte = l.compte
      where l.nbecrit = $1 order by l.nbligne`,
    [entry],
  );
  const first = rows[0];
  return {
    entry,
    date: first?.ladate,
    journal: first?.journal,
    piece: first?.piece || undefined,
    lines: rows.map((r) => ({
      line: r.nbligne,
      account: r.compte,
      accountName: r.nom ?? undefined,
      label: r.libelle,
      debit: cents(r.debit),
      credit: cents(r.credit),
      ...(r.echeance ? { dueDate: r.echeance } : {}),
      ...(r.lettrage ? { lettrage: r.lettrage } : {}),
    })),
  };
};

const lineSchema = z.object({
  account: z.string().min(3).describe("Account number, e.g. 626200 (see cogilog_list_accounts)."),
  label: z.string().optional().describe("Line label (libellé). Defaults to the entry label."),
  debit: z.number().nonnegative().optional().describe("Debit in euros."),
  credit: z.number().nonnegative().optional().describe("Credit in euros."),
  due_date: isoDate.optional().describe("Due date (échéance), YYYY-MM-DD."),
});

const newAccountsSchema = z
  .array(z.object({ account: z.string().min(3), name: z.string().min(1) }))
  .optional()
  .describe("Accounts to create when a line uses one that does not exist yet: [{account, name}].");

const commitSchema = z
  .boolean()
  .optional()
  .describe("Keep the change. Default false: dry run, everything checked then rolled back.");

const forceSchema = z
  .boolean()
  .optional()
  .describe(
    "Allow changing an entry COGILOG generated (opening, depreciation, VAT return) or one with lettered lines.",
  );

const CHECKS =
  "Checks before writing: debit = credit to the cent, at least 2 lines, no line both or neither debit " +
  "and credit, accounts and journal exist and are active, the date is in a fiscal year and after the " +
  "lock dates (company and fiscal year). DRY RUN BY DEFAULT: pass commit: true to keep it (the first " +
  "commit of a session takes a pg_dump backup). Returns the entry as stored and the fiscal-year balance " +
  "of each account touched, before and after.";

export const registerEntryTools = (server: McpServer, db: CogilogDb): void => {
  server.registerTool(
    "cogilog_create_entry",
    {
      title: "COGILOG: Create Entry",
      description: `Create a journal entry (écriture) in COGILOG, numbered after the last one. ${CHECKS}`,
      inputSchema: z.object({
        date: isoDate.describe("Entry date, YYYY-MM-DD."),
        journal: z.string().min(1).describe("Journal code: AC, VE, B1, OD…"),
        piece: z.string().optional().describe("Piece (document reference). Default empty."),
        label: z.string().optional().describe("Entry label, used for lines without their own."),
        lines: z.array(lineSchema).min(2),
        new_accounts: newAccountsSchema,
        commit: commitSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input) =>
      wrap(async () => {
        const lines = normalizeLines(input.lines, input.label ?? "");
        const commit = Boolean(input.commit);
        const guard = await prepareWrite(db, commit);
        const t = await tables(db);
        const accounts = lines.map((l) => l.account);
        const result = await db.transaction(
          async (q) => {
            await checkDate(q, t, input.date);
            const jid = await journalId(q, t, input.journal);
            const created = await checkAccounts(q, t, accounts, input.new_accounts ?? []);
            const before = await balances(q, t, accounts, input.date);
            const number = await nextEntryNumber(q, t);
            await insertLines(q, t, {
              number,
              date: input.date,
              journalId: jid,
              piece: input.piece ?? "",
              lines,
            });
            const after = await balances(q, t, accounts, input.date);
            return {
              entry: await readBack(q, t, number),
              ...(created.length ? { createdAccounts: created } : {}),
              balances: balanceDiff(accounts, before, after),
            };
          },
          { commit },
        );
        return { committed: commit, dryRun: !commit, ...result, ...guardFields(guard) };
      }),
  );

  server.registerTool(
    "cogilog_update_entry",
    {
      title: "COGILOG: Update Entry",
      description:
        "Change a journal entry by its number (`entry` from cogilog_list_entries): its date, journal or " +
        "piece, its label (applied to every line), and/or replace all its lines. The entry keeps its number. " +
        "Refused for entries COGILOG generated (opening, depreciation, VAT return) or with lettered lines, " +
        `unless force. The old date must not be locked either. ${CHECKS}`,
      inputSchema: z.object({
        entry: z.number().int().describe("Entry number (nbecrit)."),
        date: isoDate.optional().describe("New date."),
        journal: z.string().optional().describe("New journal code."),
        piece: z.string().optional().describe("New piece."),
        label: z
          .string()
          .optional()
          .describe("New label for every line (or the default for new lines)."),
        lines: z.array(lineSchema).min(2).optional().describe("Replacement lines (all of them)."),
        new_accounts: newAccountsSchema,
        force: forceSchema,
        commit: commitSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (input) =>
      wrap(async () => {
        if (
          !input.date &&
          !input.journal &&
          input.piece === undefined &&
          !input.label &&
          !input.lines
        ) {
          throw new Error("Nothing to change: pass date, journal, piece, label or lines.");
        }
        const commit = Boolean(input.commit);
        const guard = await prepareWrite(db, commit);
        const t = await tables(db);
        const result = await db.transaction(
          async (q) => {
            const existing = await loadEntry(q, t, input.entry);
            guardExisting(existing, Boolean(input.force));
            const first = existing[0] as ExistingLine;
            await checkDate(q, t, first.ladate);
            const date = input.date ?? first.ladate;
            if (date !== first.ladate) await checkDate(q, t, date);
            const jid = input.journal ? await journalId(q, t, input.journal) : first.id_cjourn;
            const piece = input.piece ?? first.piece;
            const lines = input.lines
              ? normalizeLines(input.lines, input.label ?? first.libelle)
              : normalizeLines(
                  existing.map((l) => ({
                    account: l.compte,
                    label: input.label ?? l.libelle,
                    debit: l.debit,
                    credit: l.credit,
                  })),
                  "",
                );
            const accounts = [...existing.map((l) => l.compte), ...lines.map((l) => l.account)];
            const created = await checkAccounts(
              q,
              t,
              lines.map((l) => l.account),
              input.new_accounts ?? [],
            );
            const before = new Map([
              ...(await balances(q, t, accounts, first.ladate)),
              ...(await balances(q, t, accounts, date)),
            ]);
            if (input.lines) {
              await q(`delete from ${t.cligne} where nbecrit = $1`, [input.entry]);
              await insertLines(q, t, {
                number: input.entry,
                date,
                journalId: jid,
                piece,
                lines,
                createdAt: first.tssaisie,
              });
            } else {
              await q(
                `update ${t.cligne}
                    set ladate = $2, id_cjourn = $3, piece = $4, libelle = coalesce($5, libelle),
                        id_usermod = $6, tsmod = now()
                  where nbecrit = $1`,
                [input.entry, date, jid, piece, input.label ?? null, USER_ID],
              );
            }
            const after = new Map([
              ...(await balances(q, t, accounts, first.ladate)),
              ...(await balances(q, t, accounts, date)),
            ]);
            return {
              before: {
                date: first.ladate,
                piece: first.piece || undefined,
                lines: existing.map((l) => ({
                  account: l.compte,
                  label: l.libelle,
                  debit: cents(l.debit),
                  credit: cents(l.credit),
                })),
              },
              entry: await readBack(q, t, input.entry),
              ...(created.length ? { createdAccounts: created } : {}),
              balances: balanceDiff(accounts, before, after),
            };
          },
          { commit },
        );
        return { committed: commit, dryRun: !commit, ...result, ...guardFields(guard) };
      }),
  );

  server.registerTool(
    "cogilog_delete_entry",
    {
      title: "COGILOG: Delete Entry",
      description:
        "Delete a journal entry (all its lines) by its number. Refused when its date is locked, and for " +
        "entries COGILOG generated or with lettered lines unless force. DRY RUN BY DEFAULT: pass commit: " +
        "true to delete (the first commit of a session takes a pg_dump backup). Returns the deleted lines " +
        "and the fiscal-year balance of each account, before and after.",
      inputSchema: z.object({
        entry: z.number().int().describe("Entry number (nbecrit)."),
        force: forceSchema,
        commit: commitSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ entry, force, commit: c }) =>
      wrap(async () => {
        const commit = Boolean(c);
        const guard = await prepareWrite(db, commit);
        const t = await tables(db);
        const result = await db.transaction(
          async (q) => {
            const existing = await loadEntry(q, t, entry);
            guardExisting(existing, Boolean(force));
            const first = existing[0] as ExistingLine;
            await checkDate(q, t, first.ladate);
            const deleted = await readBack(q, t, entry);
            const accounts = existing.map((l) => l.compte);
            const before = await balances(q, t, accounts, first.ladate);
            await q(`delete from ${t.cligne} where nbecrit = $1`, [entry]);
            const after = await balances(q, t, accounts, first.ladate);
            return { deleted, balances: balanceDiff(accounts, before, after) };
          },
          { commit },
        );
        return { committed: commit, dryRun: !commit, ...result, ...guardFields(guard) };
      }),
  );

  server.registerTool(
    "cogilog_set_lettering",
    {
      title: "COGILOG: Set Lettering",
      description:
        "Letter (lettrer) or unletter entry lines of one account. Lettering needs lines of the same account " +
        "whose debits and credits net to zero; the code is the account's next one (A…Z, AA…) unless given. " +
        "Unlettering clears the code on the given lines, or on every line carrying `code` for that account. " +
        "Locked dates are refused. DRY RUN BY DEFAULT: pass commit: true to keep it. Line ids are the `id` " +
        "field of cogilog_list_entries.",
      inputSchema: z.object({
        action: z.enum(["letter", "unletter"]),
        line_ids: z
          .array(z.number().int())
          .optional()
          .describe("Entry line ids (cogilog_list_entries `id`)."),
        account: z
          .string()
          .optional()
          .describe("With action unletter and code: the account to unletter."),
        code: z
          .string()
          .regex(/^[A-Z]{1,4}$/)
          .optional()
          .describe("Lettering code; letter: default next free."),
        commit: commitSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ action, line_ids, account, code, commit: c }) =>
      wrap(async () => {
        const commit = Boolean(c);
        const guard = await prepareWrite(db, commit);
        const t = await tables(db);
        const result = await db.transaction(
          async (q) => {
            type Row = {
              id: number;
              ladate: string;
              compte: string;
              debit: number;
              credit: number;
              lettrage: string | null;
            };
            let rows: Row[];
            if (line_ids?.length) {
              rows = (
                await q<Row>(
                  `select id, ladate, compte, debit, credit, lettrage from ${t.cligne} where id = any($1::int[])`,
                  [`{${line_ids.join(",")}}`],
                )
              ).rows;
              const missing = line_ids.filter((id) => !rows.some((r) => r.id === id));
              if (missing.length) throw new Error(`No lines ${missing.join(", ")}.`);
            } else if (action === "unletter" && account && code) {
              rows = (
                await q<Row>(
                  `select id, ladate, compte, debit, credit, lettrage from ${t.cligne} where compte = $1 and lettrage = $2`,
                  [account, code],
                )
              ).rows;
              if (rows.length === 0) throw new Error(`No lines lettered ${code} on ${account}.`);
            } else {
              throw new Error("Pass line_ids, or (to unletter) account and code.");
            }
            const accounts = [...new Set(rows.map((r) => r.compte))];
            if (accounts.length !== 1)
              throw new Error(`Lines span several accounts: ${accounts.join(", ")}.`);
            const acct = accounts[0] as string;
            for (const d of new Set(rows.map((r) => r.ladate))) await checkDate(q, t, d);
            let applied: string;
            if (action === "letter") {
              const already = rows.filter((r) => r.lettrage);
              if (already.length) {
                throw new Error(
                  `Already lettered: ${already.map((r) => `${r.id} (${r.lettrage})`).join(", ")}. Unletter first.`,
                );
              }
              const net = rows.reduce(
                (s, r) => s + Math.round(r.debit * 100) - Math.round(r.credit * 100),
                0,
              );
              if (net !== 0)
                throw new Error(`Lines do not net to zero (debit − credit = ${net / 100}).`);
              const { rows: codes } = await q<{ lettrage: string }>(
                `select distinct lettrage from ${t.cligne} where compte = $1 and lettrage <> ''`,
                [acct],
              );
              applied = code ?? nextLetteringCode(codes.map((r) => r.lettrage));
              if (code && codes.some((r) => r.lettrage === code)) {
                throw new Error(`Code ${code} is already used on ${acct}.`);
              }
            } else {
              applied = "";
            }
            await q(
              `update ${t.cligne} set lettrage = $2, id_usermod = $3, tsmod = now() where id = any($1::int[])`,
              [`{${rows.map((r) => r.id).join(",")}}`, applied, USER_ID],
            );
            return {
              account: acct,
              action,
              ...(applied ? { code: applied } : {}),
              lines: rows.map((r) => ({
                id: r.id,
                date: r.ladate,
                debit: cents(r.debit),
                credit: cents(r.credit),
              })),
            };
          },
          { commit },
        );
        return { committed: commit, dryRun: !commit, ...result, ...guardFields(guard) };
      }),
  );
};

const guardFields = (g: { warnings: string[]; backup?: string }) => ({
  ...(g.backup ? { backup: g.backup } : {}),
  ...(g.warnings.length ? { warnings: g.warnings } : {}),
});
