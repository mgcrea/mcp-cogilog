import type { CogilogDb } from "#/db";
import { backupDatabase } from "#/engine/backup";
import { runningApps } from "#/engine/engine";

let backedUp: string | undefined;

/**
 * Before any write: warn when COGILOG apps are open (they cache what they
 * show), and take one pg_dump before the first commit of this process.
 */
export const prepareWrite = async (
  db: CogilogDb,
  commit: boolean,
): Promise<{ warnings: string[]; backup?: string }> => {
  const warnings: string[] = [];
  if (db.engine) {
    const apps = await runningApps(db.config);
    if (apps.length) {
      warnings.push(
        `COGILOG apps are open (${apps.map((a) => a.name).join(", ")}): reopen the dossier there to see the change.`,
      );
    }
    if (commit && !backedUp) backedUp = (await backupDatabase(db.engine)).dump;
  }
  return { warnings, ...(commit && backedUp ? { backup: backedUp } : {}) };
};
