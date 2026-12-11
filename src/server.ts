import { McpServer } from "@modelcontextprotocol/server";

import { BUILD_INFO } from "#/build-info";
import { isConfigured, type Config } from "#/config";
import { CogilogDb } from "#/db";
import { Engine } from "#/engine/engine";
import type { Logger } from "#/env";
import { registerTools } from "#/tools/index";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;

export type CreateServerOptions = { config: Config; logger?: Logger };

export type CreatedServer = {
  server: McpServer;
  /** Absent when unconfigured: only cogilog_status is registered then. */
  db: CogilogDb | undefined;
};

export const createServer = ({ config, logger }: CreateServerOptions): CreatedServer => {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // The engine (local install) is optional: without it the server still
  // queries a database it can reach, it just cannot start one.
  let engine: Engine | undefined;
  let engineError: string | undefined;
  try {
    engine = new Engine(config);
  } catch (err) {
    engineError = err instanceof Error ? err.message : String(err);
  }
  const db = isConfigured(config) ? new CogilogDb(config, engine, logger) : undefined;
  registerTools(server, config, engine, engineError, db);
  return { server, db };
};
