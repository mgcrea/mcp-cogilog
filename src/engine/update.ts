import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { backupDatabase } from "#/engine/backup";
import { runningApps, type Engine } from "#/engine/engine";
import { run, runOk } from "#/engine/exec";
import {
  bundleVersion,
  compareVersions,
  engineBundleVersion,
  formatEngineVersion,
} from "#/engine/versions";

/** An installer payload: the `Contents/Resources/Install` folder of a COGILOG updater app. */
type Source = { label: string; installDir: string; detach?: () => Promise<void> };

type Candidate = {
  name: string;
  src: string;
  dest: string;
  /** Lives in the engine folder: replacing it needs the database stopped. */
  engine: boolean;
  version: string | undefined;
  /** Plain binaries (COGILOGDetection) carry no version: they follow their source's engine version. */
  file: boolean;
  source: string;
};

export type PlanItem = {
  name: string;
  dest: string;
  from: string | undefined;
  to: string | undefined;
  action: "update" | "up-to-date" | "skip";
  reason?: string;
  source: string;
  engine: boolean;
};

const findInstallDirs = (root: string): string[] => {
  const direct = join(root, "Contents", "Resources", "Install");
  if (root.endsWith(".app")) return existsSync(direct) ? [direct] : [];
  return readdirSync(root)
    .filter((n) => n.endsWith(".app"))
    .map((n) => join(root, n, "Contents", "Resources", "Install"))
    .filter((p) => existsSync(p));
};

/** Mount point of a DMG that is already attached, if any. */
const existingMount = async (dmg: string): Promise<string | undefined> => {
  const res = await run("/usr/bin/hdiutil", ["info", "-plist"]);
  if (res.code !== 0) return undefined;
  // `hdiutil info -plist` is XML: one <dict> per image, image-path before its system-entities.
  const target = realpathSync(dmg);
  const images = res.stdout.split("<key>image-path</key>").slice(1);
  for (const chunk of images) {
    const path = /<string>([^<]*)<\/string>/.exec(chunk)?.[1];
    if (!path || path !== target) continue;
    const mount = /<key>mount-point<\/key>\s*<string>([^<]*)<\/string>/.exec(chunk)?.[1];
    if (mount) return mount;
  }
  return undefined;
};

const openSource = async (path: string): Promise<Source[]> => {
  if (!existsSync(path)) throw new Error(`Not found: ${path}`);
  if (path.endsWith(".dmg")) {
    const mounted = await existingMount(path);
    if (mounted) {
      return findInstallDirs(mounted).map((installDir) => ({ label: basename(path), installDir }));
    }
    const mountPoint = await mkdtemp(join(tmpdir(), "cogilog-dmg-"));
    await runOk("/usr/bin/hdiutil", [
      "attach",
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      mountPoint,
      path,
    ]);
    const detach = async () => {
      await run("/usr/bin/hdiutil", ["detach", "-quiet", mountPoint]);
      await rm(mountPoint, { recursive: true, force: true });
    };
    const dirs = findInstallDirs(mountPoint);
    if (dirs.length === 0) await detach();
    return dirs.map((installDir, i) => ({
      label: basename(path),
      installDir,
      ...(i === 0 ? { detach } : {}),
    }));
  }
  if (statSync(path).isDirectory()) {
    return findInstallDirs(path).map((installDir) => ({ label: basename(path), installDir }));
  }
  throw new Error(`Expected a COGILOG .dmg, a mounted volume or an updater .app: ${path}`);
};

const sha256 = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

const collectCandidates = async (engine: Engine, source: Source): Promise<Candidate[]> => {
  const out: Candidate[] = [];
  const appsSrc = join(source.installDir, "COGILOG");
  if (existsSync(appsSrc)) {
    for (const name of readdirSync(appsSrc).filter((n) => n.endsWith(".app"))) {
      const src = join(appsSrc, name);
      out.push({
        name,
        src,
        dest: join(engine.config.appsDir, name),
        engine: false,
        version: await bundleVersion(src),
        file: false,
        source: source.label,
      });
    }
  }
  const commun = join(source.installDir, "commun");
  if (existsSync(commun)) {
    const engineVersion = formatEngineVersion(
      await engineBundleVersion(join(commun, "CGDatabase.app")),
    );
    for (const name of readdirSync(commun).filter((n) => !n.startsWith("."))) {
      const src = join(commun, name);
      const isApp = name.endsWith(".app");
      out.push({
        name,
        src,
        dest: join(engine.paths.dir, name),
        engine: true,
        version:
          name === "CGDatabase.app"
            ? engineVersion
            : isApp
              ? await bundleVersion(src)
              : engineVersion,
        file: !isApp,
        source: source.label,
      });
    }
  }
  return out;
};

const installedVersion = async (c: Candidate): Promise<string | undefined> => {
  if (c.name === "CGDatabase.app") return formatEngineVersion(await engineBundleVersion(c.dest));
  if (c.file) return undefined;
  return bundleVersion(c.dest);
};

const decide = async (engine: Engine, c: Candidate, force: boolean): Promise<PlanItem> => {
  const base = { name: c.name, dest: c.dest, to: c.version, source: c.source, engine: c.engine };
  if (!existsSync(c.dest)) {
    return { ...base, from: undefined, action: "skip", reason: "not installed" };
  }
  if (c.name === "CGDatabase.app") {
    const major = c.version?.split(".")[0];
    if (major !== engine.paths.version) {
      return {
        ...base,
        from: await installedVersion(c),
        action: "skip",
        reason: `PostgreSQL ${major} would need a data migration (pg_upgrade); use the COGILOG installer for that`,
      };
    }
  }
  if (c.file) {
    const same = sha256(c.src) === sha256(c.dest);
    if (same) return { ...base, from: c.version, action: force ? "update" : "up-to-date" };
    const installedEngine = formatEngineVersion(
      await engineBundleVersion(engine.paths.cgDatabaseApp),
    );
    const newer =
      !installedEngine || !c.version || compareVersions(c.version, installedEngine) >= 0;
    return newer || force
      ? { ...base, from: "different build", action: "update" }
      : { ...base, from: "newer build", action: "skip", reason: "installed engine is newer" };
  }
  const from = await installedVersion(c);
  if (!from || !c.version) return { ...base, from, action: "update", reason: "version unknown" };
  const cmp = compareVersions(c.version, from);
  if (cmp > 0) return { ...base, from, action: "update" };
  if (cmp === 0) return { ...base, from, action: force ? "update" : "up-to-date" };
  return force
    ? { ...base, from, action: "update", reason: "forced downgrade" }
    : { ...base, from, action: "skip", reason: "installed is newer" };
};

/** Replace `dest` with a copy of `src`, without the download quarantine flag. */
const replaceBundle = async (src: string, dest: string): Promise<void> => {
  const staged = `${dest}.cogilog-new`;
  const old = `${dest}.cogilog-old`;
  await rm(staged, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });
  await runOk("/usr/bin/ditto", ["--noqtn", src, staged]);
  await rename(dest, old);
  try {
    await rename(staged, dest);
  } catch (err) {
    await rename(old, dest);
    throw err;
  }
  await rm(old, { recursive: true, force: true });
};

export type UpdateResult = {
  plan: PlanItem[];
  applied: boolean;
  backup?: string;
  restarted: boolean;
};

/**
 * Install the apps and engine parts from COGILOG updater DMGs by copying the
 * bundles, the part of the vendor installer that matters, without its side
 * effects (re-registering the login item, rewriting the database config,
 * editing the Dock). Only components already installed are touched, never
 * downgraded, and the database data folder is never modified.
 */
export const updateFromSources = async (
  engine: Engine,
  paths: string[],
  opts: { dryRun?: boolean; force?: boolean; log?: (line: string) => void } = {},
): Promise<UpdateResult> => {
  const log = opts.log ?? (() => {});
  const sources: Source[] = [];
  try {
    for (const p of paths) sources.push(...(await openSource(p)));
    if (sources.length === 0)
      throw new Error("No COGILOG installer payload found in the given paths.");

    // Newest candidate per destination across all sources.
    const best = new Map<string, Candidate>();
    for (const source of sources) {
      for (const c of await collectCandidates(engine, source)) {
        const prev = best.get(c.dest);
        if (!prev || compareVersions(c.version ?? "0", prev.version ?? "0") > 0)
          best.set(c.dest, c);
      }
    }
    const plan: PlanItem[] = [];
    for (const c of best.values()) plan.push(await decide(engine, c, opts.force ?? false));
    plan.sort((a, b) => Number(a.engine) - Number(b.engine) || a.name.localeCompare(b.name));

    const todo = plan.filter((p) => p.action === "update");
    if (opts.dryRun || todo.length === 0) return { plan, applied: false, restarted: false };

    const apps = await runningApps(engine.config);
    if (apps.length > 0) {
      throw new Error(`Quit the COGILOG apps first: ${apps.map((a) => a.name).join(", ")}.`);
    }

    let backup: string | undefined;
    let restarted = false;
    const engineTodo = todo.filter((p) => p.engine);
    const wasRunning = (await engine.serverPid()) !== undefined;
    if (engineTodo.length > 0 && wasRunning) {
      if (engine.config.user && engine.config.password) {
        log("Backing up the database…");
        backup = (await backupDatabase(engine)).dump;
      }
      log("Stopping the database…");
      await engine.stop();
    }
    for (const item of todo) {
      const c = best.get(item.dest);
      if (!c) continue;
      log(`Installing ${item.name} ${item.from ?? "?"} → ${item.to ?? "?"}`);
      await replaceBundle(c.src, c.dest);
    }
    if (engineTodo.length > 0 && wasRunning) {
      log("Starting the database…");
      await engine.ensureRunning();
      restarted = true;
    }
    return { plan, applied: true, ...(backup ? { backup } : {}), restarted };
  } finally {
    for (const s of sources) await s.detach?.();
  }
};
