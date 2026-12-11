// Calls every read tool against the live COGILOG database: `node --import tsx scripts/smoke.ts`.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { loadConfig } from "#/config";
import { loadEnvFile } from "#/env";
import { createServer } from "#/server";

loadEnvFile();
const { server, db } = createServer({ config: loadConfig() });
const [ct, st] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "smoke", version: "0" });
await Promise.all([server.connect(st), client.connect(ct)]);

const LAST_YEAR = new Date().getFullYear() - 1;
const cligne = await db!.table("cligne");
const lastEntry =
  (await db!.read<{ n: number }>(`select max(nbecrit) as n from ${cligne}`)).rows[0]?.n ?? 0;
const calls: [string, Record<string, unknown>][] = [
  ["cogilog_status", {}],
  ["cogilog_list_fiscal_years", {}],
  ["cogilog_list_journals", {}],
  ["cogilog_list_accounts", { prefix: "4456" }],
  ["cogilog_get_balance", { fiscal_year: LAST_YEAR, group_digits: 1 }],
  ["cogilog_get_balance", { fiscal_year: LAST_YEAR, prefix: ["512"] }],
  ["cogilog_list_entries", { fiscal_year: LAST_YEAR, limit: 2 }],
  ["cogilog_list_entries", { journal: "OD", whole_entries: true, limit: 1 }],
  ["cogilog_get_entry", { entry: lastEntry }],
  ["cogilog_list_fixed_assets", { status: "active" }],
  ["cogilog_list_tables", { company_only: true }],
  ["cogilog_describe_table", { table: "mexerc00001" }],
  [
    "cogilog_query",
    {
      sql: "select count(*) as n, round(sum(debit)::numeric,2) as d from cligne00001 where ladate >= $1",
      params: [`${LAST_YEAR}-01-01`],
    },
  ],
  ["cogilog_query", { sql: "delete from cligne00001 where id = -1" }],
  ["cogilog_query", { sql: "select 1; delete from cligne00001 where id = -1" }],
  ["cogilog_query", { sql: "copy (select 1) to program 'true'" }],
];
for (const [name, args] of calls) {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = res.content[0]?.text ?? "";
  console.log(
    `\n## ${name} ${JSON.stringify(args)}${res.isError ? "  [ERROR]" : ""}\n${text.slice(0, 700)}${text.length > 700 ? ` … (${text.length} chars)` : ""}`,
  );
}
console.log("\ntools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
await db?.close();
process.exit(0);
