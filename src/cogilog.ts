#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "#/config";
import { disableAutostart, enableAutostart } from "#/engine/autostart";
import { backupDatabase } from "#/engine/backup";
import { autostartState, Engine } from "#/engine/engine";
import { updateFromSources } from "#/engine/update";
import { loadEnvFile } from "#/env";

const USAGE = `Usage: cogilog <command> [options]

Run the COGILOG database without COGILOG Startup.

Commands:
  status                 Database, helper processes, open apps and login item
  start                  Start PostgreSQL (and COGILOGDetection) if not running
  stop [--force]         Back up, then stop PostgreSQL and the COGILOG helpers
                         (--force: even with COGILOG apps open; --no-backup)
  restart                stop + start
  open <app>             Start the database if needed, then open a COGILOG app
                         (compta, immos, tva, liasses, … or the full app name)
  backup                 pg_dump the database into the backup folder
  update <dmg|dir>...    Install apps/engine from COGILOG updater DMGs without
                         running the installer (--dry-run, --force)
  autostart [enable|disable]
                         Show, enable or disable COGILOG Startup at login
  psql [args...]         psql on the COGILOG database with the configured role

Configuration comes from COGILOG_* variables or a .env file (see .env.example).`;

const ok = (msg: string) => console.log(`\u001b[32m✓\u001b[0m ${msg}`);
const info = (msg: string) => console.log(`\u001b[34m▶\u001b[0m ${msg}`);

const resolveApp = (appsDir: string, name: string): string | undefined => {
  if (!existsSync(appsDir)) return undefined;
  const wanted = name.toLowerCase().replace(/\.app$/, "");
  const apps = readdirSync(appsDir).filter((n) => n.endsWith(".app"));
  const exact = apps.find((n) => n.toLowerCase().replace(/\.app$/, "") === wanted);
  const short = apps.find((n) => n.toLowerCase() === `cogilog ${wanted}.app`);
  const partial = apps.find((n) => n.toLowerCase().includes(wanted));
  const hit = exact ?? short ?? partial;
  return hit ? join(appsDir, hit) : undefined;
};

const main = async (): Promise<number> => {
  loadEnvFile();
  const argv = process.argv.slice(2);
  // psql gets its arguments untouched: parseArgs would read its flags (-Atc…) as ours.
  if (argv[0] === "psql") {
    const engine = new Engine(loadConfig());
    await engine.ensureRunning();
    const res = spawnSync(engine.binPath("psql"), argv.slice(1), {
      stdio: "inherit",
      env: engine.libpqEnv(),
    });
    return res.status ?? 1;
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      force: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-backup": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) {
    console.log(USAGE);
    return command || values.help ? 0 : 1;
  }

  const config = loadConfig();
  const engine = new Engine(config);
  const canBackup = Boolean(config.user && config.password);

  switch (command) {
    case "status": {
      const s = await engine.status();
      if (values.json) {
        console.log(JSON.stringify(s, null, 2));
        return 0;
      }
      console.log(`Engine     ${s.engineDir} (PostgreSQL ${s.engineVersion ?? "?"})`);
      console.log(
        `Database   ${s.running ? `running, PID ${s.pid}` : "stopped"}${s.running ? (s.accepting ? ", accepting connections" : ", NOT accepting connections") : ""}`,
      );
      if (s.startedWith) console.log(`           ${s.startedWith}`);
      console.log(
        `Detection  ${s.detectionPids.length ? `running (${s.detectionPids.join(", ")})` : "stopped"}`,
      );
      console.log(
        `Backup app ${s.backupAgentPids.length ? `running (${s.backupAgentPids.join(", ")})` : "stopped"}`,
      );
      console.log(
        `Open apps  ${s.openApps.length ? s.openApps.map((a) => a.name).join(", ") : "none"}`,
      );
      console.log(`Login item ${s.autostart}`);
      return 0;
    }
    case "start": {
      const started = await engine.start();
      ok(
        started.postgres
          ? `PostgreSQL started on port ${config.port}`
          : "PostgreSQL already running",
      );
      if (started.detection) ok("COGILOGDetection started");
      if (started.record) ok(`Engine record for the apps: ${started.record}`);
      if (started.recordError)
        console.error(`! Could not write the engine record: ${started.recordError}`);
      if (!started.record && !started.recordError) {
        console.error(
          "! No credentials: the engine record the apps check (typebase.libre7) was not refreshed.",
        );
      }
      return 0;
    }
    case "stop":
    case "restart": {
      if ((await engine.serverPid()) !== undefined && canBackup && !values["no-backup"]) {
        info("Backing up…");
        ok(`Backup: ${(await backupDatabase(engine)).dump}`);
      }
      const stopped = await engine.stop({ force: Boolean(values.force) });
      ok(stopped.postgres ? "PostgreSQL stopped" : "PostgreSQL was not running");
      if (stopped.helpers.length) ok(`Stopped helper processes ${stopped.helpers.join(", ")}`);
      if (command === "restart") {
        await engine.start();
        ok(`PostgreSQL started on port ${config.port}`);
      }
      return 0;
    }
    case "open": {
      const name = rest.join(" ");
      if (!name) throw new Error("Which app? e.g. `cogilog open compta`");
      const app = resolveApp(config.appsDir, name);
      if (!app) throw new Error(`No COGILOG app matching "${name}" in ${config.appsDir}`);
      if (await engine.ensureRunning()) ok("PostgreSQL started");
      spawnSync("/usr/bin/open", [app], { stdio: "inherit" });
      ok(`Opened ${app.split("/").pop()}`);
      return 0;
    }
    case "backup": {
      if (!canBackup) throw new Error("Set COGILOG_USER / COGILOG_PASSWORD to back up.");
      await engine.ensureRunning();
      const res = await backupDatabase(engine);
      ok(`${res.dump} (${(res.bytes / 1024).toFixed(0)} KB)`);
      if (res.pruned.length)
        ok(`Deleted ${res.pruned.length} backup files older than ${config.backupKeepDays} days`);
      return 0;
    }
    case "update": {
      if (rest.length === 0) throw new Error("Pass one or more COGILOG updater .dmg files.");
      const res = await updateFromSources(engine, rest, {
        dryRun: Boolean(values["dry-run"]),
        force: Boolean(values.force),
        log: info,
      });
      for (const p of res.plan) {
        const what =
          p.action === "update"
            ? `${p.from ?? "?"} → ${p.to ?? "?"}`
            : p.action === "up-to-date"
              ? `${p.from ?? ""} up to date`
              : `skipped: ${p.reason}`;
        console.log(`  ${p.action === "update" ? "↑" : " "} ${p.name.padEnd(32)} ${what}`);
      }
      if (res.applied) ok(`Updated${res.backup ? ` (backup: ${res.backup})` : ""}`);
      else if (values["dry-run"]) info("Dry run: nothing installed.");
      else ok("Everything is up to date.");
      return 0;
    }
    case "autostart": {
      const action = rest[0];
      if (action === "disable") ok(`Login item: ${await disableAutostart()}`);
      else if (action === "enable")
        ok(`Login item: ${await enableAutostart()} (takes effect at next login)`);
      else console.log(`Login item: ${autostartState()}`);
      return 0;
    }
    default:
      console.error(USAGE);
      return 1;
  }
};

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\u001b[31m✗\u001b[0m ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
