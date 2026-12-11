import { existsSync } from "node:fs";
import { join } from "node:path";

import { readPlist } from "#/engine/exec";

/**
 * Compare dotted numeric versions ("26.09" vs "26.5", "2026.4" vs "2026.10").
 * Missing segments count as 0; non-numeric segments compare as 0 too, which is
 * enough for COGILOG's purely numeric bundle versions.
 */
export const compareVersions = (a: string, b: string): number => {
  const pa = a.split(".").map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.split(".").map((s) => Number.parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
};

/** CFBundleShortVersionString of an .app, or undefined when it has none. */
export const bundleVersion = async (appPath: string): Promise<string | undefined> => {
  const plist = join(appPath, "Contents", "Info.plist");
  if (!existsSync(plist)) return undefined;
  const info = await readPlist(plist);
  const v = info.CFBundleShortVersionString;
  return typeof v === "string" ? v : undefined;
};

export type EngineVersion = { major: number; update: number };

/**
 * CGDatabase.app's own `version.plist` ({version: 17, update: 12}), which the
 * COGILOG apps compare against what they expect. `update` is the PostgreSQL
 * minor version (17.12).
 */
export const engineBundleVersion = async (
  cgDatabaseApp: string,
): Promise<EngineVersion | undefined> => {
  const plist = join(cgDatabaseApp, "Contents", "Resources", "version.plist");
  if (!existsSync(plist)) return undefined;
  const v = await readPlist(plist);
  const major = Number(v.version);
  const update = Number(v.update);
  if (!Number.isFinite(major) || !Number.isFinite(update)) return undefined;
  return { major, update };
};

export const formatEngineVersion = (v: EngineVersion | undefined): string | undefined =>
  v ? `${v.major}.${v.update}` : undefined;
