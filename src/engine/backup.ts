import { readdirSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Engine } from "#/engine/engine";
import { runOk } from "#/engine/exec";

const pad2 = (n: number): string => String(n).padStart(2, "0");

export type BackupResult = { dump: string; globals: string; bytes: number; pruned: string[] };

const stamp = (d = new Date()): string => {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
};

const BACKUP_FILE = /^(?:[\w-]+-\d{8}-\d{6}\.dump|globals-\d{8}-\d{6}\.sql)$/;

/**
 * pg_dump of the COGILOG database (custom format, restorable with pg_restore)
 * plus the roles (pg_dumpall --globals-only), into the backup folder. Backups
 * older than the retention are deleted afterwards. This replaces the daily
 * COGILOG Backup run once COGILOG Startup is no longer launched at login.
 */
export const backupDatabase = async (engine: Engine): Promise<BackupResult> => {
  const { config } = engine;
  const env = engine.libpqEnv();
  await mkdir(config.backupDir, { recursive: true });
  const ts = stamp();
  const dump = join(config.backupDir, `${config.database}-${ts}.dump`);
  const globals = join(config.backupDir, `globals-${ts}.sql`);
  await runOk(engine.binPath("pg_dump"), ["-Fc", "-f", dump, config.database], {
    env,
    timeoutMs: 600_000,
  });
  await runOk(engine.binPath("pg_dumpall"), ["--globals-only", "-f", globals], { env });

  const cutoff = Date.now() - config.backupKeepDays * 86_400_000;
  const pruned: string[] = [];
  for (const name of readdirSync(config.backupDir)) {
    if (!BACKUP_FILE.test(name)) continue;
    const path = join(config.backupDir, name);
    if (statSync(path).mtimeMs < cutoff) {
      await rm(path);
      pruned.push(name);
    }
  }
  return { dump, globals, bytes: statSync(dump).size, pruned };
};
