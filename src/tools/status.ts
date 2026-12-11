import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { isConfigured, setupInstructions, type Config } from "#/config";
import type { CogilogDb } from "#/db";
import type { Engine } from "#/engine/engine";
import { wrap } from "#/tools/util";

/**
 * Registered unconditionally, before any credential check, so an unconfigured
 * server answers "here is what to set" instead of closing the connection.
 */
export const registerStatusTool = (
  server: McpServer,
  config: Config,
  engine: Engine | undefined,
  engineError: string | undefined,
  db: CogilogDb | undefined,
): void => {
  server.registerTool(
    "cogilog_status",
    {
      title: "COGILOG: Status",
      description:
        "Report the COGILOG database state (engine, running or not, open COGILOG apps), the company file " +
        "the tools read, the installed COGILOG app schema versions, whether writes are allowed and, when " +
        "something is missing, what to set. Starts the database when it is down (unless COGILOG_AUTOSTART=0). " +
        "Call this first when a tool you expected is not listed.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const out: Record<string, unknown> = {
          configured: isConfigured(config),
          allowWrites: config.allowWrites,
          setup: setupInstructions(config),
        };
        if (engineError) out.engineError = engineError;
        if (db) {
          try {
            const suffix = await db.dossier();
            const [{ rows: info }, { rows: companies }, { rows: software }] = await Promise.all([
              db.read<{ server_version: string }>(
                "select current_setting('server_version') as server_version",
              ),
              db.read("select id, nom as name, siren from entreprise order by id"),
              db.read(
                `select t.logiciel as software, t.version as schema_version, t.datemaj as migrated_at
                   from dossier d join typelogiciel t on t.id = d.id_logiciel
                  where d.id_entreprise = $1 order by t.id`,
                [Number(suffix)],
              ),
            ]);
            out.database = {
              serverVersion: info[0]?.server_version,
              companySuffix: suffix,
              companies,
              software,
            };
          } catch (err) {
            out.databaseError = err instanceof Error ? err.message : String(err);
          }
        }
        if (engine) {
          const s = await engine.status();
          out.engine = {
            dir: s.engineDir,
            version: s.engineVersion,
            running: s.running,
            accepting: s.accepting,
            detection: s.detectionPids.length > 0,
            openApps: s.openApps.map((a) => a.name),
            loginItem: s.autostart,
          };
        }
        return out;
      }),
  );
};
