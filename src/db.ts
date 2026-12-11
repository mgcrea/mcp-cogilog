import pg from "pg";

import type { Config } from "#/config";
import type { Engine } from "#/engine/engine";
import type { Logger } from "#/env";

const { Pool, types } = pg;

/** NOLOGIN role every read runs as (SET LOCAL ROLE), so a read can never write or run programs. */
export const READER_ROLE = "mcp_reader";

const DATE_OIDS = new Set([1082, 1114, 1184]); // date, timestamp, timestamptz
const NUMBER_OIDS = new Set([20, 1700]); // int8 (counts), numeric (rounded sums)

/** Dates stay `YYYY-MM-DD` strings (no timezone shift); counts and sums become numbers. */
const typeParser = {
  getTypeParser: ((oid: number, format?: string) => {
    if (DATE_OIDS.has(oid)) return (v: string) => v;
    if (NUMBER_OIDS.has(oid)) return (v: string) => Number(v);
    return types.getTypeParser(oid, format as "text");
  }) as typeof types.getTypeParser,
};

export type Param = string | number | boolean | null;

export type QueryResult<T> = {
  rows: T[];
  rowCount: number;
  fields: string[];
  truncated: boolean;
};

export type TxQuery = <R = Record<string, unknown>>(
  sql: string,
  params?: Param[],
) => Promise<{ rows: R[]; rowCount: number }>;

export type WriteStatement = { sql: string; params?: Param[] };

export type WriteResult = {
  committed: boolean;
  statements: { sql: string; rowCount: number; rows?: Record<string, unknown>[] }[];
};

const isConnectionRefused = (err: unknown): boolean => {
  const e = err as { code?: string; errors?: { code?: string }[] };
  return e?.code === "ECONNREFUSED" || Boolean(e?.errors?.some((x) => x.code === "ECONNREFUSED"));
};

/**
 * Access to the COGILOG `serveur` database. Starts the engine on first use
 * when it is down (COGILOG_AUTOSTART), and runs every read in a read-only
 * transaction, as a single statement, under a role without superuser rights.
 */
export class CogilogDb {
  private pool: pg.Pool | undefined;
  private readerRole: string | null | undefined;
  private dossierSuffix: string | undefined;

  constructor(
    readonly config: Config,
    readonly engine: Engine | undefined,
    private readonly logger: Logger = {},
  ) {}

  private getPool(): pg.Pool {
    if (!this.pool) {
      this.pool = new Pool({
        host: this.config.host,
        port: this.config.port,
        database: this.config.database,
        user: this.config.user,
        password: this.config.password,
        application_name: "mcp-cogilog",
        max: 4,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        types: typeParser,
      });
      this.pool.on("error", (err) => this.logger.warn?.(`idle client error: ${err.message}`));
    }
    return this.pool;
  }

  private async connect(): Promise<pg.PoolClient> {
    try {
      return await this.getPool().connect();
    } catch (err) {
      if (!isConnectionRefused(err) || !this.engine || !this.config.autostart) throw err;
      this.logger.warn?.("database is down, starting it");
      await this.engine.ensureRunning();
      return this.getPool().connect();
    }
  }

  /**
   * Create the NOLOGIN reader role once (needs a superuser login, like `mcp`).
   * Without it, reads still run in read-only transactions.
   */
  private async ensureReaderRole(client: pg.PoolClient): Promise<string | null> {
    if (this.readerRole !== undefined) return this.readerRole;
    const { rows } = await client.query<{ rolsuper: boolean; exists: boolean }>(
      `select (select rolsuper from pg_roles where rolname = current_user) as rolsuper,
              exists (select 1 from pg_roles where rolname = $1) as exists`,
      [READER_ROLE],
    );
    const row = rows[0];
    if (row?.exists) {
      this.readerRole = row.rolsuper ? READER_ROLE : null;
    } else if (row?.rolsuper) {
      await client.query(`create role ${READER_ROLE} nologin`);
      await client.query(`grant pg_read_all_data to ${READER_ROLE}`);
      this.logger.warn?.(`created role ${READER_ROLE} (read-only, no login)`);
      this.readerRole = READER_ROLE;
    } else {
      this.readerRole = null;
    }
    return this.readerRole;
  }

  /** Run one read-only statement. Rows beyond `maxRows` are dropped and flagged. */
  async read<T = Record<string, unknown>>(
    sql: string,
    params: Param[] = [],
    opts: { maxRows?: number; timeoutMs?: number } = {},
  ): Promise<QueryResult<T>> {
    const client = await this.connect();
    try {
      const role = await this.ensureReaderRole(client);
      await client.query("begin read only");
      await client.query(`set local statement_timeout = ${Math.trunc(opts.timeoutMs ?? 30_000)}`);
      if (role) await client.query(`set local role ${role}`);
      // Extended protocol: a single statement only, so `commit; delete …` cannot ride along.
      const res = await client.query({
        text: sql,
        values: params,
        queryMode: "extended",
      } as pg.QueryConfig);
      const max = opts.maxRows ?? this.config.maxRows;
      const rows = (res.rows ?? []) as T[];
      return {
        rows: rows.slice(0, max),
        rowCount: res.rowCount ?? rows.length,
        fields: (res.fields ?? []).map((f) => f.name),
        truncated: rows.length > max,
      };
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  }

  /**
   * Run `fn` in one read-write transaction with a client of its own; rolled
   * back unless `commit` is set, and always on error.
   */
  async transaction<T>(fn: (q: TxQuery) => Promise<T>, opts: { commit: boolean }): Promise<T> {
    const client = await this.connect();
    try {
      await client.query("begin");
      await client.query("set local statement_timeout = 120000");
      const q: TxQuery = async <R = Record<string, unknown>>(sql: string, params: Param[] = []) => {
        const res = await client.query({
          text: sql,
          values: params,
          queryMode: "extended",
        } as pg.QueryConfig);
        return { rows: (res.rows ?? []) as R[], rowCount: res.rowCount ?? 0 };
      };
      const result = await fn(q);
      await client.query(opts.commit ? "commit" : "rollback");
      return result;
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Run statements in one transaction; rolled back unless `commit` is set. */
  async write(statements: WriteStatement[], opts: { commit: boolean }): Promise<WriteResult> {
    const client = await this.connect();
    try {
      await client.query("begin");
      await client.query("set local statement_timeout = 120000");
      const out: WriteResult["statements"] = [];
      for (const s of statements) {
        const res = await client.query({
          text: s.sql,
          values: s.params ?? [],
          queryMode: "extended",
        } as pg.QueryConfig);
        out.push({
          sql: s.sql,
          rowCount: res.rowCount ?? 0,
          ...(res.rows?.length ? { rows: res.rows.slice(0, 50) as Record<string, unknown>[] } : {}),
        });
      }
      await client.query(opts.commit ? "commit" : "rollback");
      return { committed: opts.commit, statements: out };
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Table suffix of the company file: `00001` for the tables `cligne00001`,
   * `ccompt00001`, … COGILOG_DOSSIER, or the only company in `entreprise`.
   */
  async dossier(): Promise<string> {
    if (this.dossierSuffix) return this.dossierSuffix;
    if (this.config.dossier) {
      this.dossierSuffix = this.config.dossier;
      return this.dossierSuffix;
    }
    const { rows } = await this.read<{ id: number; nom: string }>(
      "select id, nom from entreprise where coalesce(archive, false) = false order by id",
    );
    if (rows.length !== 1) {
      const list = rows.map((r) => `${String(r.id).padStart(5, "0")} ${r.nom}`).join(", ");
      throw new Error(
        rows.length === 0
          ? "No company (entreprise) in the COGILOG database."
          : `Several companies (${list}): set COGILOG_DOSSIER to the one to use.`,
      );
    }
    this.dossierSuffix = String(rows[0]?.id).padStart(5, "0");
    return this.dossierSuffix;
  }

  /** `cligne` → `cligne00001` for the configured company. */
  async table(prefix: string): Promise<string> {
    if (!/^[a-z]+$/.test(prefix)) throw new Error(`Bad table prefix: ${prefix}`);
    return `${prefix}${await this.dossier()}`;
  }

  async close(): Promise<void> {
    await this.pool?.end();
    this.pool = undefined;
  }
}
