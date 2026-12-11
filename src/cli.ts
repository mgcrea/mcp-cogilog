#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { BUILD_INFO } from "#/build-info";
import { isConfigured, loadConfig, setupInstructions } from "#/config";
import { loadEnvFile } from "#/env";
import { createServer } from "#/server";

const logger = {
  debug: (...args: unknown[]) => {
    if (process.env.COGILOG_DEBUG) console.error("[cogilog-mcp]", ...args);
  },
  warn: (...args: unknown[]) => console.error("[cogilog-mcp]", ...args),
  error: (...args: unknown[]) => console.error("[cogilog-mcp]", ...args),
};

const main = async (): Promise<void> => {
  loadEnvFile(logger);
  logger.warn(
    `${BUILD_INFO.name}@${BUILD_INFO.version} (git ${BUILD_INFO.gitCommit} ${BUILD_INFO.gitCommitDate}, node ${process.version})`,
  );
  const config = loadConfig();
  const { server, db } = createServer({ config, logger });
  await server.connect(new StdioServerTransport());
  logger.warn(`connected (writes ${config.allowWrites ? "ALLOWED" : "disabled"})`);
  if (!isConfigured(config)) {
    logger.warn("not configured, only cogilog_status is available:");
    for (const line of setupInstructions(config)) logger.warn(`  ${line}`);
  }
  const shutdown = (signal: string): void => {
    logger.warn(`received ${signal}, shutting down`);
    void db?.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
};

main().catch((err: unknown) => {
  console.error("[cogilog-mcp] fatal:", err);
  process.exit(1);
});
