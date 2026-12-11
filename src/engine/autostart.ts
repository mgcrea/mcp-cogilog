import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";

import { autostartState, launchAgentPaths, type AutostartState } from "#/engine/engine";
import { run } from "#/engine/exec";

/**
 * Stop COGILOG Startup from running at login: unload the LaunchAgent and park
 * its plist outside ~/Library/LaunchAgents (so it can be put back verbatim).
 * Running processes are left alone; `cogilog stop` handles those.
 */
export const disableAutostart = async (): Promise<AutostartState> => {
  const p = launchAgentPaths();
  if (!existsSync(p.active)) return autostartState();
  const uid = process.getuid?.() ?? 501;
  await run("/bin/launchctl", ["bootout", `gui/${uid}`, p.active]);
  await mkdir(dirname(p.parked), { recursive: true });
  await rename(p.active, p.parked);
  return autostartState();
};

/**
 * Put the parked LaunchAgent back. It is not loaded right away on purpose:
 * COGILOG Startup clears postmaster.pid when it starts the engine, which would
 * fight a database this tool already started. It takes effect at next login.
 */
export const enableAutostart = async (): Promise<AutostartState> => {
  const p = launchAgentPaths();
  if (existsSync(p.active) || !existsSync(p.parked)) return autostartState();
  await rename(p.parked, p.active);
  return autostartState();
};
