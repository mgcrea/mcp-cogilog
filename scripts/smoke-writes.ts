// Dry runs of the entry tools against the live COGILOG database (nothing is committed):
// `node --import tsx scripts/smoke-writes.ts`.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { loadConfig } from "#/config";
import { loadEnvFile } from "#/env";
import { createServer } from "#/server";

loadEnvFile();
const { server, db } = createServer({
  config: loadConfig({ ...process.env, COGILOG_ALLOW_WRITES: "1" }),
});
const [ct, st] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "smoke-writes", version: "0" });
await Promise.all([server.connect(st), client.connect(ct)]);

const cligne = await db!.table("cligne");
const one = async <R>(sql: string) => (await db!.read<R>(sql)).rows[0] as R;
const last = await one<{ n: number; d: string }>(
  `select nbecrit as n, ladate as d from ${cligne} where type = 0 and lettrage = '' order by nbecrit desc limit 1`,
);
const old = await one<{ n: number }>(
  `select nbecrit as n from ${cligne} where ladate <= '2009-12-31' limit 1`,
);
const an = await one<{ n: number }>(
  `select nbecrit as n from ${cligne} where type = 2 order by nbecrit desc limit 1`,
);
const lettered = await one<{ compte: string; lettrage: string }>(
  `select compte, lettrage from ${cligne} where lettrage <> '' order by id desc limit 1`,
);
const pair = (
  await db!.read<{ id: number }>(
    `select a.id from ${cligne} a join ${cligne} b on b.compte = a.compte and b.debit = a.credit and b.credit = a.debit
      and a.id < b.id where a.lettrage = '' and b.lettrage = '' and a.compte like '401%' and a.debit > 0
      order by a.id desc limit 1`,
  )
).rows;
const pairIds = pair.length
  ? (
      await db!.read<{ id: number }>(
        `select b.id from ${cligne} a join ${cligne} b on b.compte = a.compte and b.debit = a.credit and b.credit = a.debit
          and a.id < b.id and b.lettrage = '' where a.id = ${pair[0]!.id} limit 1`,
      )
    ).rows
      .map((r) => r.id)
      .concat(pair[0]!.id)
  : [];

const calls: [string, Record<string, unknown>][] = [
  [
    "cogilog_create_entry",
    {
      date: "2026-12-11",
      journal: "OD",
      piece: "TEST",
      label: "Smoke test",
      lines: [
        { account: "627000", debit: 12.34 },
        { account: "512000", credit: 12.34 },
      ],
    },
  ],
  [
    "cogilog_create_entry",
    {
      date: "2009-06-30",
      journal: "OD",
      label: "locked",
      lines: [
        { account: "627000", debit: 1 },
        { account: "512000", credit: 1 },
      ],
    },
  ],
  [
    "cogilog_create_entry",
    {
      date: "2026-12-11",
      journal: "ZZ",
      label: "x",
      lines: [
        { account: "999999", debit: 1 },
        { account: "512000", credit: 2 },
      ],
    },
  ],
  [
    "cogilog_create_entry",
    {
      date: "2026-12-11",
      journal: "OD",
      label: "x",
      lines: [
        { account: "467999", debit: 1 },
        { account: "512000", credit: 1 },
      ],
      new_accounts: [{ account: "467999", name: "Test" }],
    },
  ],
  ["cogilog_update_entry", { entry: last.n, label: "Libellé modifié" }],
  ["cogilog_delete_entry", { entry: last.n }],
  ["cogilog_delete_entry", { entry: old.n, force: true }],
  ["cogilog_delete_entry", { entry: an.n }],
  [
    "cogilog_set_lettering",
    { action: "unletter", account: lettered.compte, code: lettered.lettrage },
  ],
  ...(pairIds.length === 2
    ? [
        ["cogilog_set_lettering", { action: "letter", line_ids: pairIds }] as [
          string,
          Record<string, unknown>,
        ],
      ]
    : []),
];
for (const [name, args] of calls) {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  const text = res.content[0]?.text ?? "";
  console.log(
    `\n## ${name} ${JSON.stringify(args)}${res.isError ? "  [ERROR]" : ""}\n${text.slice(0, 900)}${text.length > 900 ? ` … (${text.length} chars)` : ""}`,
  );
}
const after = await one<{ n: number }>(`select max(nbecrit) as n from ${cligne}`);
console.log(`\nmax nbecrit after: ${after.n} (unchanged if dry runs rolled back)`);
await db?.close();
process.exit(0);
