import type { McpServer } from "@modelcontextprotocol/server";

import { isConfigured, type Config } from "#/config";
import type { CogilogDb } from "#/db";
import type { Engine } from "#/engine/engine";
import { registerAccountingTools } from "#/tools/accounting";
import { registerAssetTools } from "#/tools/assets";
import { registerSqlTools } from "#/tools/sql";
import { registerStatusTool } from "#/tools/status";

/**
 * cogilog_status comes first and unconditionally, so an unconfigured server
 * still says what to set. Everything else needs database credentials;
 * cogilog_execute also needs COGILOG_ALLOW_WRITES.
 */
export const registerTools = (
  server: McpServer,
  config: Config,
  engine: Engine | undefined,
  engineError: string | undefined,
  db: CogilogDb | undefined,
): void => {
  registerStatusTool(server, config, engine, engineError, db);
  if (!db || !isConfigured(config)) return;
  registerAccountingTools(server, db);
  registerAssetTools(server, db);
  registerSqlTools(server, db, config.allowWrites);
};
