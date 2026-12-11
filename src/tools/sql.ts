import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { CogilogDb } from "#/db";
import { backupDatabase } from "#/engine/backup";
import { runningApps } from "#/engine/engine";
import { wrap } from "#/tools/util";

const param = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const registerSqlTools = (server: McpServer, db: CogilogDb, allowWrites: boolean): void => {
  server.registerTool(
    "cogilog_list_tables",
    {
      title: "COGILOG: List Tables",
      description:
        "List the tables of the COGILOG database with estimated row counts. Company tables end with the " +
        "company suffix (cligne00001 entry lines, ccompt00001 accounts, cjourn00001 journals, mexerc00001 " +
        "fiscal years, immobi00001 fixed assets, ifamil00001 asset families); shared tables have none " +
        "(entreprise, dossier, typelogiciel, licence…).",
      inputSchema: z.object({
        company_only: z
          .boolean()
          .optional()
          .describe("Only the current company's tables. Default false."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ company_only }) =>
      wrap(async () => {
        const suffix = await db.dossier();
        const { rows } = await db.read<{ table: string; rows: number }>(
          `select relname as table, n_live_tup as rows from pg_stat_user_tables
            where schemaname = 'public' ${company_only ? "and relname like '%' || $1" : ""}
            order by relname`,
          company_only ? [suffix] : [],
          { maxRows: 1000 },
        );
        return { companySuffix: suffix, tables: rows };
      }),
  );

  server.registerTool(
    "cogilog_describe_table",
    {
      title: "COGILOG: Describe Table",
      description:
        "Columns of a table (name, type, nullable, default), to write cogilog_query SQL.",
      inputSchema: z.object({
        table: z.string().regex(/^\w+$/).describe("Table name, e.g. cligne00001."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ table }) =>
      wrap(async () => {
        const { rows } = await db.read(
          `select column_name as name, data_type as type, is_nullable = 'YES' as nullable, column_default as default
             from information_schema.columns where table_schema = 'public' and table_name = $1
            order by ordinal_position`,
          [table],
          { maxRows: 1000 },
        );
        if (rows.length === 0) throw new Error(`No table ${table}.`);
        return rows;
      }),
  );

  server.registerTool(
    "cogilog_query",
    {
      title: "COGILOG: SQL Query (read-only)",
      description:
        "Run one read-only SQL statement on the COGILOG PostgreSQL database and return the rows. It runs in " +
        "a READ ONLY transaction as a role without superuser rights, with a 30 s timeout; one statement per " +
        "call. Use $1, $2… placeholders with `params`. Amounts are double precision: round sums with " +
        "round(sum(x)::numeric, 2). Dates come back as YYYY-MM-DD strings.",
      inputSchema: z.object({
        sql: z.string().min(1).describe("A single SELECT / WITH / EXPLAIN / SHOW statement."),
        params: z.array(param).optional().describe("Values for $1, $2… placeholders."),
        max_rows: z.number().int().min(1).max(10_000).optional().describe("Row cap. Default 500."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sql, params, max_rows }) =>
      wrap(async () => {
        const res = await db.read(sql, params ?? [], max_rows ? { maxRows: max_rows } : {});
        return {
          rowCount: res.rowCount,
          truncated: res.truncated,
          fields: res.fields,
          rows: res.rows,
        };
      }),
  );

  if (!allowWrites) return;

  let backedUp: string | undefined;

  server.registerTool(
    "cogilog_execute",
    {
      title: "COGILOG: Execute SQL (writes)",
      description:
        "Run SQL statements that change the COGILOG database (INSERT/UPDATE/DELETE), all in one transaction. " +
        "DRY RUN BY DEFAULT: the transaction is rolled back and only the affected row counts are reported. " +
        "Pass commit: true to keep the changes; the first commit of a session takes a pg_dump backup first. " +
        "COGILOG computes balances from cligne lines, so a set of entry lines must balance per entry " +
        "(nbecrit) and use existing accounts (ccompt) and journals (cjourn). Quit COGILOG Compta/Immos " +
        "before committing: they cache data while open.",
      inputSchema: z.object({
        statements: z
          .array(z.object({ sql: z.string().min(1), params: z.array(param).optional() }))
          .min(1)
          .describe("Statements run in order, each with its own $1… placeholders."),
        commit: z.boolean().optional().describe("Keep the changes. Default false (dry run)."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ statements, commit }) =>
      wrap(async () => {
        const warnings: string[] = [];
        if (db.engine) {
          const apps = await runningApps(db.config);
          if (apps.length)
            warnings.push(`COGILOG apps are open: ${apps.map((a) => a.name).join(", ")}.`);
        }
        if (commit && !backedUp && db.engine) {
          backedUp = (await backupDatabase(db.engine)).dump;
        }
        const res = await db.write(
          statements.map((s) => ({ sql: s.sql, ...(s.params ? { params: s.params } : {}) })),
          { commit: Boolean(commit) },
        );
        return {
          ...res,
          dryRun: !commit,
          ...(commit && backedUp ? { backup: backedUp } : {}),
          ...(warnings.length ? { warnings } : {}),
        };
      }),
  );
};
