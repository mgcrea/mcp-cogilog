import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { CogilogDb } from "#/db";
import { cents, isoDate, likeEscape, Where, wrap } from "#/tools/util";

/** COGILOG Immos depreciation method codes (1 always comes with a 1.25/1.75/2.25 coefficient). */
const METHODS: Record<number, string> = { 0: "linear", 1: "declining" };

type AssetRow = {
  id: number;
  code: number;
  identif: string;
  ref: string | null;
  family: string | null;
  compteimmo: string | null;
  compteamt: string | null;
  comptedot: string | null;
  entree: string | null;
  debut: string | null;
  valachatht: number;
  tva: number;
  amtfiscbase: number;
  amtfiscduree: number;
  amtfisctype: number;
  amtfisccoef: number;
  amtfiscant: number;
  amtfiscdatereprise: string | null;
  amtecoamtfisc: boolean;
  amtecobase: number;
  amtecoduree: number;
  amtecotype: number;
  amtecocoef: number;
  amtecoant: number;
  datesortie: string | null;
  prixcession: number;
  motifsortie: string | null;
  note: string | null;
  analytique: string | null;
};

const schedule = (
  base: number,
  years: number,
  type: number,
  coef: number,
  prior: number,
  resumed: string | null,
) => ({
  base: cents(base),
  years,
  method: METHODS[type] ?? type,
  ...(type === 1 ? { coefficient: coef } : {}),
  ...(prior ? { priorDepreciation: cents(prior) } : {}),
  ...(resumed ? { resumedOn: resumed } : {}),
});

export const registerAssetTools = (server: McpServer, db: CogilogDb): void => {
  server.registerTool(
    "cogilog_list_fixed_assets",
    {
      title: "COGILOG: List Fixed Assets",
      description:
        "List the fixed assets (immobilisations) from COGILOG Immos: label, family and its accounts " +
        "(asset 2xxxxx, depreciation 28xxxx, expense 681xxx), acquisition date, gross value (HT), the " +
        "fiscal and accounting depreciation plans (base, years, linear/declining with coefficient, prior " +
        "depreciation when taken over from elsewhere) and disposal. Depreciation amounts per year are " +
        "computed by COGILOG and posted as OD entries of type depreciation (see cogilog_list_entries).",
      inputSchema: z.object({
        status: z
          .enum(["active", "disposed", "all"])
          .optional()
          .describe("active = not disposed (as of `as_of` when given). Default all."),
        as_of: isoDate
          .optional()
          .describe("Reference date for `status` (YYYY-MM-DD). Default today."),
        search: z.string().optional().describe("Text to find in the asset label or reference."),
        account: z.string().regex(/^\d+$/).optional().describe("Asset account prefix, e.g. 2183."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ status, as_of, search, account }) =>
      wrap(async () => {
        const [immobi, ifamil] = await Promise.all([db.table("immobi"), db.table("ifamil")]);
        const w = new Where();
        const asOf = as_of ?? new Date().toISOString().slice(0, 10);
        if (status === "active") w.add("(i.datesortie is null or i.datesortie > ?::date)", asOf);
        if (status === "disposed")
          w.add("i.datesortie is not null and i.datesortie <= ?::date", asOf);
        if (search) {
          const s = `%${likeEscape(search)}%`;
          w.add("(i.identif ilike ? or i.ref ilike ?)", s, s);
        }
        if (account) w.add("f.compteimmo like ?", `${account}%`);
        const { rows, truncated } = await db.read<AssetRow>(
          `select i.*, f.nom as family, f.compteimmo, f.compteamt, f.comptedot
             from ${immobi} i left join ${ifamil} f on f.id = i.id_ifamil
             ${w} order by i.entree, i.code`,
          w.params,
        );
        const assets = rows.map((r) => ({
          id: r.id,
          code: r.code,
          label: r.identif,
          ref: r.ref || undefined,
          family: r.family ?? undefined,
          accounts: {
            asset: r.compteimmo || undefined,
            depreciation: r.compteamt || undefined,
            expense: r.comptedot || undefined,
          },
          acquired: r.entree,
          depreciationStart: r.debut,
          grossValue: cents(r.valachatht),
          vat: cents(r.tva),
          fiscal: schedule(
            r.amtfiscbase,
            r.amtfiscduree,
            r.amtfisctype,
            r.amtfisccoef,
            r.amtfiscant,
            r.amtfiscdatereprise,
          ),
          accounting: r.amtecoamtfisc
            ? "same as fiscal"
            : schedule(r.amtecobase, r.amtecoduree, r.amtecotype, r.amtecocoef, r.amtecoant, null),
          ...(r.datesortie
            ? {
                disposal: {
                  date: r.datesortie,
                  price: cents(r.prixcession),
                  reason: r.motifsortie || undefined,
                },
              }
            : {}),
          note: r.note || undefined,
        }));
        const gross = assets.reduce((s, a) => s + a.grossValue, 0);
        return { count: assets.length, truncated, totalGrossValue: cents(gross), assets };
      }),
  );
};
