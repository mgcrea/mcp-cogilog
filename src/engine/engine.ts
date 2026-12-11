import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Config } from "#/config";
import { pidsMatching, run, runOk } from "#/engine/exec";
import { writeStartupRecord } from "#/engine/startup-record";
import { compareVersions, engineBundleVersion, formatEngineVersion } from "#/engine/versions";

export type EnginePaths = {
  /** `/Users/Shared/COGILOG/17` */
  dir: string;
  version: string;
  cgDatabaseApp: string;
  bin: string;
  data: string;
  detection: string;
  backupAgent: string;
  startupApp: string;
};

/** Engine folders under the root that hold a CGDatabase.app, newest first. */
export const listEngineVersions = (root: string): string[] => {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => /^\d+(\.\d+)*$/.test(name) && existsSync(join(root, name, "CGDatabase.app")))
    .toSorted((a, b) => compareVersions(b, a));
};

export const resolveEngine = (config: Config): EnginePaths => {
  const version = config.engineVersion ?? listEngineVersions(config.root)[0];
  if (!version) {
    throw new Error(
      `No COGILOG engine found under ${config.root} (expected <version>/CGDatabase.app). ` +
        "Install COGILOG once, or set COGILOG_ROOT / COGILOG_ENGINE_VERSION.",
    );
  }
  const dir = join(config.root, version);
  const cgDatabaseApp = join(dir, "CGDatabase.app");
  return {
    dir,
    version,
    cgDatabaseApp,
    bin: join(cgDatabaseApp, "Contents", "Resources", "bin"),
    data: join(dir, "data"),
    detection: join(dir, "COGILOGDetection"),
    backupAgent: join(dir, "COGILOG Backup.app", "Contents", "MacOS", "COGILOG Backup"),
    startupApp: join(dir, "COGILOG Startup.app"),
  };
};

export type ProcessInfo = { pid: number; name: string };

/** COGILOG apps currently open (Compta, Immos, …): stopping the database under them loses work. */
export const runningApps = async (config: Config): Promise<ProcessInfo[]> => {
  const res = await run("/bin/ps", ["-axo", "pid=,command="]);
  const prefix = `${config.appsDir.toLowerCase()}/`;
  const apps: ProcessInfo[] = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const command = m[2];
    if (!command.toLowerCase().startsWith(prefix)) continue;
    const app = /\/([^/]+)\.app\/Contents\/MacOS\//.exec(command);
    apps.push({ pid: Number(m[1]), name: app?.[1] ?? command });
  }
  return apps;
};

const LAUNCH_AGENT_LABEL = "com.cogilog.Startup";

export const launchAgentPaths = (home = process.env.HOME ?? "") => ({
  active: join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`),
  parked: join(
    home,
    "Library",
    "Application Support",
    "COGILOG",
    "disabled",
    `${LAUNCH_AGENT_LABEL}.plist`,
  ),
});

export type AutostartState = "enabled" | "disabled" | "absent";

export const autostartState = (): AutostartState => {
  const p = launchAgentPaths();
  if (existsSync(p.active)) return "enabled";
  if (existsSync(p.parked)) return "disabled";
  return "absent";
};

export type EngineStatus = {
  engineDir: string;
  /** Installed engine, from CGDatabase.app's version.plist. */
  engineVersion: string | undefined;
  dataDir: string;
  dataExists: boolean;
  running: boolean;
  pid: number | undefined;
  /** Options the running postmaster was started with (postmaster.opts). */
  startedWith: string | undefined;
  accepting: boolean;
  detectionPids: number[];
  backupAgentPids: number[];
  openApps: ProcessInfo[];
  autostart: AutostartState;
  logFile: string;
};

export type StartResult = {
  postgres: boolean;
  detection: boolean;
  /** The engine record written to typebase.libre7 (absent without credentials). */
  record?: string;
  recordError?: string;
};

export class Engine {
  readonly paths: EnginePaths;

  constructor(readonly config: Config) {
    this.paths = resolveEngine(config);
  }

  private pgBin(name: string): string {
    return join(this.paths.bin, name);
  }

  /** pg_ctl status: running PID, or undefined when stopped. */
  async serverPid(): Promise<number | undefined> {
    const res = await run(this.pgBin("pg_ctl"), ["-D", this.paths.data, "status"]);
    if (res.code !== 0) return undefined;
    const m = /PID:\s*(\d+)/.exec(res.stdout);
    return m?.[1] ? Number(m[1]) : undefined;
  }

  async accepting(): Promise<boolean> {
    const res = await run(this.pgBin("pg_isready"), [
      "-q",
      "-h",
      this.config.host,
      "-p",
      String(this.config.port),
    ]);
    return res.code === 0;
  }

  async status(): Promise<EngineStatus> {
    const [pid, accepting, detectionPids, backupAgentPids, openApps, version] = await Promise.all([
      this.serverPid(),
      this.accepting(),
      pidsMatching(this.paths.detection),
      pidsMatching(this.paths.backupAgent),
      runningApps(this.config),
      engineBundleVersion(this.paths.cgDatabaseApp),
    ]);
    const optsFile = join(this.paths.data, "postmaster.opts");
    return {
      engineDir: this.paths.dir,
      engineVersion: formatEngineVersion(version),
      dataDir: this.paths.data,
      dataExists: existsSync(join(this.paths.data, "PG_VERSION")),
      running: pid !== undefined,
      pid,
      startedWith:
        pid !== undefined && existsSync(optsFile)
          ? readFileSync(optsFile, "utf8").trim()
          : undefined,
      accepting,
      detectionPids,
      backupAgentPids,
      openApps,
      autostart: autostartState(),
      logFile: this.config.logFile,
    };
  }

  /**
   * Start PostgreSQL on the COGILOG data folder (and COGILOGDetection), the way
   * COGILOG Startup does at login. A no-op for whatever is already running,
   * except the engine record the apps check (typebase.libre7), which is always
   * refreshed. Returns what was started.
   */
  async start(): Promise<StartResult> {
    if (!existsSync(join(this.paths.data, "PG_VERSION"))) {
      throw new Error(`No database cluster at ${this.paths.data}. Install COGILOG once first.`);
    }
    let postgres = false;
    if ((await this.serverPid()) === undefined) {
      await mkdir(dirname(this.config.logFile), { recursive: true });
      // No `-o` server options on purpose: the COGILOG apps refuse to log in
      // ("login failed incompatible database") when the postmaster was started
      // with options COGILOG Startup does not pass (tested with
      // listen_addresses=localhost). Configuration stays in the data folder.
      const res = await run(
        this.pgBin("pg_ctl"),
        ["-D", this.paths.data, "-l", this.config.logFile, "-w", "-t", "60", "start"],
        { timeoutMs: 90_000 },
      );
      if (res.code !== 0) {
        throw new Error(
          `pg_ctl start failed (${res.code}): ${(res.stderr || res.stdout).trim()}\n` +
            `See ${this.config.logFile} and Console.app (postgres logs to syslog).`,
        );
      }
      postgres = true;
    }
    let detection = false;
    if (this.config.detection && existsSync(this.paths.detection)) {
      if ((await pidsMatching(this.paths.detection)).length === 0) {
        const child = spawn(this.paths.detection, [], { detached: true, stdio: "ignore" });
        child.unref();
        detection = true;
      }
    }
    let record: string | undefined;
    let recordError: string | undefined;
    try {
      record = await writeStartupRecord(this);
    } catch (err) {
      recordError = err instanceof Error ? err.message : String(err);
    }
    return {
      postgres,
      detection,
      ...(record ? { record } : {}),
      ...(recordError ? { recordError } : {}),
    };
  }

  /** Start the database when it is down; resolves once it accepts connections. */
  async ensureRunning(): Promise<boolean> {
    if (await this.accepting()) return false;
    const { postgres } = await this.start();
    for (let i = 0; i < 30 && !(await this.accepting()); i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return postgres;
  }

  /** Stop COGILOGDetection, COGILOG Backup and PostgreSQL (fast shutdown: clean, no data loss). */
  async stop(opts: { force?: boolean } = {}): Promise<{ postgres: boolean; helpers: number[] }> {
    const apps = await runningApps(this.config);
    if (apps.length > 0 && !opts.force) {
      throw new Error(
        `COGILOG apps are open (${apps.map((a) => a.name).join(", ")}). Quit them first, or pass --force.`,
      );
    }
    const helpers = [
      ...(await pidsMatching(this.paths.detection)),
      ...(await pidsMatching(this.paths.backupAgent)),
    ];
    for (const pid of helpers) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    let postgres = false;
    if ((await this.serverPid()) !== undefined) {
      await runOk(
        this.pgBin("pg_ctl"),
        ["-D", this.paths.data, "-m", "fast", "-w", "-t", "60", "stop"],
        {
          timeoutMs: 90_000,
        },
      );
      postgres = true;
    }
    return { postgres, helpers };
  }

  /** Environment for libpq tools (pg_dump, psql) connecting with the configured role. */
  libpqEnv(): NodeJS.ProcessEnv {
    if (!this.config.user || !this.config.password) {
      throw new Error("COGILOG_USER / COGILOG_PASSWORD are not set.");
    }
    return {
      ...process.env,
      PGHOST: this.config.host,
      PGPORT: String(this.config.port),
      PGUSER: this.config.user,
      PGPASSWORD: this.config.password,
      PGDATABASE: this.config.database,
    };
  }

  binPath(name: string): string {
    return this.pgBin(name);
  }
}
