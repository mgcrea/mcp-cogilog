import { join } from "node:path";

import pg from "pg";

import type { Engine } from "#/engine/engine";
import { runOk } from "#/engine/exec";
import { bundleVersion, engineBundleVersion } from "#/engine/versions";

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * COGILOG Startup records the engine it launched in `typebase.libre7`, and the
 * apps read that record (not the binaries) to decide whether the engine is
 * recent enough: a stale record makes Immos refuse to log in with
 * "Ce logiciel est trop ancien … Mise à jour du moteur de base de données".
 *
 * Observed format (fields separated by `;`):
 *   0 macOS version · 1 PostgreSQL major · 2 PostgreSQL minor ("update") ·
 *   3 COGILOG Startup version · 4 COGILOG Backup version ·
 *   5 start time (local, YYYY-MM-DD HH:MM:SS) · 6 unknown ("2") ·
 *   7 IPv4 addresses joined by "-" · 8 launcher app name · (trailing ";")
 *
 * Fields 0-5 are rewritten; the others are kept as they are.
 */
export const buildStartupRecord = (
  previous: string | null | undefined,
  info: {
    macos: string;
    major: number;
    update: number;
    startup: string;
    backup: string;
    startedAt: Date;
  },
): string => {
  const d = info.startedAt;
  const ts = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const fields = (previous ?? "").split(";");
  while (fields.length < 10) fields.push("");
  fields[0] = info.macos;
  fields[1] = String(info.major);
  fields[2] = String(info.update);
  fields[3] = info.startup;
  fields[4] = info.backup;
  fields[5] = ts;
  if (!fields[6]) fields[6] = "2";
  if (!fields[7]) fields[7] = "127.0.0.1";
  if (!fields[8]) fields[8] = "COGILOG Startup.app";
  return fields.join(";");
};

/** Rewrite `typebase.libre7` for the engine that is running now. Needs credentials. */
export const writeStartupRecord = async (engine: Engine): Promise<string | undefined> => {
  const { config, paths } = engine;
  if (!config.user || !config.password) return undefined;
  const version = await engineBundleVersion(paths.cgDatabaseApp);
  if (!version) return undefined;
  const macos = (await runOk("/usr/bin/sw_vers", ["-productVersion"])).trim();
  const startup = (await bundleVersion(paths.startupApp)) ?? "";
  const backup = (await bundleVersion(join(paths.dir, "COGILOG Backup.app"))) ?? "";

  const client = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    application_name: "cogilog-cli",
  });
  await client.connect();
  try {
    const { rows } = await client.query<{ libre7: string | null }>(
      "select libre7 from typebase limit 1",
    );
    if (rows.length === 0) return undefined;
    const record = buildStartupRecord(rows[0]?.libre7, {
      macos,
      major: version.major,
      update: version.update,
      startup,
      backup,
      startedAt: new Date(),
    });
    await client.query("update typebase set libre7 = $1", [record]);
    return record;
  } finally {
    await client.end();
  }
};
