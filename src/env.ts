import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Logger = {
  debug?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

/** The package root: `dist/` or `src/` sits one level below it. */
const packageRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Load `.env` from the working directory, then from the package root (so the
 * `cogilog` CLI works from any folder). Variables already set by the launcher
 * take precedence: process.loadEnvFile does not overwrite existing keys.
 */
export const loadEnvFile = (logger?: Logger): void => {
  const paths = [...new Set([resolve(".env"), resolve(packageRoot(), ".env")])];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      process.loadEnvFile(path);
      logger?.debug?.(`loaded env file ${path}`);
    } catch (err) {
      logger?.warn?.(`could not load env file ${path}: ${String(err)}`);
    }
  }
};
