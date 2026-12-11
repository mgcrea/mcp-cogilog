import { execFile } from "node:child_process";

export type ExecResult = { code: number; stdout: string; stderr: string };

/** Run a command without a shell; never throws on a non-zero exit (the code is returned). */
export const run = (
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<ExecResult> =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        env: opts.env ?? process.env,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") {
          // Spawn failure (ENOENT, timeout kill, …) rather than a plain non-zero exit.
          reject(new Error(`${cmd} failed: ${err.message}${stderr ? `\n${stderr}` : ""}`));
          return;
        }
        resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
      },
    );
  });

/** Run a command and throw with its stderr when it exits non-zero. */
export const runOk = async (
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string> => {
  const res = await run(cmd, args, opts);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new Error(`${cmd.split("/").pop()} exited ${res.code}${detail ? `: ${detail}` : ""}`);
  }
  return res.stdout;
};

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** PIDs whose full command line starts with `prefix` (case-insensitive: /Applications is). */
export const pidsMatching = async (prefix: string): Promise<number[]> => {
  const res = await run("/usr/bin/pgrep", ["-i", "-f", `^${escapeRegex(prefix)}`]);
  if (res.code !== 0) return [];
  return res.stdout
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
};

/** Read a plist (XML or binary) as JSON via plutil. */
export const readPlist = async (path: string): Promise<Record<string, unknown>> => {
  const out = await runOk("/usr/bin/plutil", ["-convert", "json", "-o", "-", path]);
  return JSON.parse(out) as Record<string, unknown>;
};
