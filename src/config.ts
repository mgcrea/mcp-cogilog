import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

const ConfigSchema = z.object({
  /** Where COGILOG keeps its engine folders (`17/`, `14/`, …), each with `CGDatabase.app` and `data/`. */
  root: z.string().min(1),
  /** Engine folder to use (`17`). Auto-detected (highest installed) when unset. */
  engineVersion: z.string().min(1).optional(),
  /** Where the COGILOG apps live. */
  appsDir: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().positive(),
  database: z.string().min(1),
  // Optional so that "nothing is configured" is a describable state rather
  // than a startup crash: an MCP server that throws at startup shows up in the
  // client as a bare "Connection closed", with stderr swallowed.
  user: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  /** Table suffix of the company file (`00001` → `cligne00001`). Auto-detected when unset. */
  dossier: z
    .string()
    .regex(/^\d{5}$/, "COGILOG_DOSSIER is the 5-digit table suffix, e.g. 00001.")
    .optional(),
  allowWrites: z.boolean(),
  /** Start the database on first use when it is down. */
  autostart: z.boolean(),
  /** Start COGILOGDetection (the Bonjour announcer the apps use to find the server) with the database. */
  detection: z.boolean(),
  backupDir: z.string().min(1),
  backupKeepDays: z.number().int().positive(),
  logFile: z.string().min(1),
  /** Row cap for query results returned to the model. */
  maxRows: z.number().int().positive(),
});

export type Config = z.infer<typeof ConfigSchema>;

const str = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

const expandHome = (value: string): string => value.replace(/^~(?=\/|$)/, homedir());

const int = (value: string | undefined): number | undefined => {
  const s = str(value);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isInteger(n) ? n : undefined;
};

const isTruthy = (value: string | undefined): boolean =>
  value === "1" || value?.toLowerCase() === "true";

/** Opt-out flag: on unless explicitly set to a falsy value. */
const isEnabledByDefault = (value: string | undefined): boolean => {
  const s = str(value);
  if (s === undefined) return true;
  return !(s === "0" || s.toLowerCase() === "false");
};

export const defaultBackupDir = (): string =>
  join(homedir(), "Library", "Application Support", "COGILOG", "pg-dumps");

export const defaultLogFile = (): string =>
  join(homedir(), "Library", "Logs", "COGILOG", "postgres.log");

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config =>
  ConfigSchema.parse({
    root: expandHome(str(env.COGILOG_ROOT) ?? "/Users/Shared/COGILOG"),
    engineVersion: str(env.COGILOG_ENGINE_VERSION),
    appsDir: expandHome(str(env.COGILOG_APPS_DIR) ?? "/Applications/COGILOG"),
    host: str(env.COGILOG_HOST) ?? "127.0.0.1",
    port: int(env.COGILOG_PORT) ?? 64998,
    database: str(env.COGILOG_DATABASE) ?? "serveur",
    user: str(env.COGILOG_USER),
    password: str(env.COGILOG_PASSWORD),
    dossier: str(env.COGILOG_DOSSIER),
    allowWrites: isTruthy(env.COGILOG_ALLOW_WRITES),
    autostart: isEnabledByDefault(env.COGILOG_AUTOSTART),
    detection: isEnabledByDefault(env.COGILOG_DETECTION),
    backupDir: expandHome(str(env.COGILOG_BACKUP_DIR) ?? defaultBackupDir()),
    backupKeepDays: int(env.COGILOG_BACKUP_KEEP_DAYS) ?? 40,
    logFile: expandHome(str(env.COGILOG_LOG_FILE) ?? defaultLogFile()),
    maxRows: int(env.COGILOG_MAX_ROWS) ?? 500,
  });

/** True once the server has the credentials it needs to query the database. */
export const isConfigured = (config: Config): boolean => Boolean(config.user && config.password);

/** Returned by cogilog_status and printed to stderr at startup. */
export const setupInstructions = (config: Config): string[] => {
  if (isConfigured(config)) return [];
  return [
    "Set COGILOG_USER and COGILOG_PASSWORD to a PostgreSQL login on the COGILOG database " +
      "(the COGILOG apps' own `jbo` password is machine-computed and unknown, so create a " +
      "dedicated role once, e.g. `mcp`).",
    "Then restart the server.",
  ];
};
