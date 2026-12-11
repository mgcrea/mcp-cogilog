# @mgcrea/mcp-cogilog

Run a local [COGILOG](https://www.cogilog.com) install (Compta, Immos, …) without COGILOG Startup at
login, and give an AI agent seamless access to its PostgreSQL database.

Two binaries:

- **`cogilog`**: start, stop, back up and update the COGILOG engine by hand.
- **`mcp-cogilog`**: an MCP server (stdio) with accounting tools over the database. It starts the engine
  on first use when it is down.

## How COGILOG runs

COGILOG bundles a stock PostgreSQL in `/Users/Shared/COGILOG/<major>/CGDatabase.app` with its data in
`/Users/Shared/COGILOG/<major>/data` (port **64998**, database **`serveur`**). The installer registers
`~/Library/LaunchAgents/com.cogilog.Startup.plist`, which at every login runs COGILOG Startup. Startup
launches three things and exits:

| Process              | Role                                                          |
| -------------------- | ------------------------------------------------------------- |
| `postgres -D data`   | the database                                                  |
| `COGILOGDetection`   | announces the server on the network (Bonjour `_cogilog._tcp`) |
| `COGILOG Backup.app` | scheduled backups                                             |

Startup also records the running engine in `typebase.libre7`
(`macOS;17;12;<Startup version>;<Backup version>;<start time>;…`). **The apps read that record, not the
binaries**, so after an engine update, Immos refuses to log in ("login failed incompatible database",
"Ce logiciel est trop ancien") until the record says the new version. `cogilog start` rewrites it.

Things learned the hard way:

- The apps check `pg_ctl status` / `postmaster.pid` on the host, so the engine must be the native
  cluster: a Docker PostgreSQL always looks stopped to them.
- Start postgres **without extra server options**. With `-o "-c listen_addresses=localhost"` the apps
  refuse to log in. The engine listens the way COGILOG configured it (`listen_addresses='*'`,
  scram-sha-256 auth, SSL for remote hosts).
- The apps' `jbo` password is computed at runtime and unknown, so the tools use their own login role.
- Apps outside `/Applications` show a "Le logiciel n'est pas correctement installé" warning at launch;
  Continuer works.

## The `cogilog` command

```sh
cogilog status                  # engine, helper processes, open apps, login item
cogilog start                   # postgres + COGILOGDetection, refreshes typebase.libre7
cogilog open compta             # start if needed, then open COGILOG Compta (immos, tva, liasses…)
cogilog stop [--force]          # pg_dump backup, then stop postgres and the COGILOG helpers
cogilog backup                  # pg_dump into ~/Library/Application Support/COGILOG/pg-dumps
cogilog autostart disable       # unload the login item, park its plist (enable puts it back)
cogilog update ~/Downloads/majcompta.dmg ~/Downloads/majimmos.dmg [--dry-run]
cogilog psql -c 'select count(*) from cligne00001'
```

`update` installs COGILOG updater DMGs without running the installer. It copies the newest app and
engine bundles over the installed ones without the quarantine flag, never downgrades, and never
touches `data/`. It skips components that aren't installed and a PostgreSQL major upgrade, which needs
`pg_upgrade` and the real installer. When the engine changes, it backs up, stops, replaces and
restarts. Open each updated app once afterwards: the apps migrate their own tables on first launch.

Backups: `stop`, `update` and the first committed MCP write take a `pg_dump -Fc` (plus roles), kept
40 days. Restore with `pg_restore --clean -d serveur <file>.dump`.

## MCP tools

| Tool                                             |                                                                                   |
| ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `cogilog_status`                                 | engine and database state, company file, app schema versions, setup hints         |
| `cogilog_list_fiscal_years`                      | exercices with start/end, lock date, line counts                                  |
| `cogilog_list_journals`                          | journals (AC, VE, B1, OD, AN) with line counts                                    |
| `cogilog_list_accounts`                          | chart of accounts by prefix or name                                               |
| `cogilog_get_balance`                            | trial balance over a fiscal year or dates, by account or class                    |
| `cogilog_list_entries`                           | entry lines filtered by period, journal, account, piece, label, amount, lettering |
| `cogilog_get_entry`                              | one entry (or every entry of a piece) with totals and balance check               |
| `cogilog_list_fixed_assets`                      | Immos assets: family accounts, gross value, depreciation plans, disposals         |
| `cogilog_list_tables` / `cogilog_describe_table` | schema discovery                                                                  |
| `cogilog_query`                                  | any read-only SQL statement                                                       |
| `cogilog_create_entry`                           | new entry, checked: balanced, accounts/journal exist, date after the lock dates   |
| `cogilog_update_entry`                           | change an entry's date, journal, piece, labels or lines, same checks              |
| `cogilog_delete_entry`                           | delete an entry whose date is not locked                                          |
| `cogilog_set_lettering`                          | letter / unletter lines of one account that net to zero                           |
| `cogilog_execute`                                | any write SQL, in one transaction                                                 |

The five write tools exist only with `COGILOG_ALLOW_WRITES=1`, and are dry runs unless `commit: true`
(the first commit of a session takes a `pg_dump` backup). The entry tools refuse any date on or before
the company lock dates (`entreprise.verroucompta`, `verroucomptadef`) or the fiscal year's own lock, and
leave entries COGILOG generates (opening, depreciation, VAT return) or lettered lines alone unless
`force: true`.

Reads run in a `READ ONLY` transaction, as a single statement (extended protocol), under the NOLOGIN
role `mcp_reader` (`pg_read_all_data`, no superuser), which the server creates on first use. Writes
run in one transaction.

Tables of the company file end with its 5-digit suffix: `cligne00001` (entry lines: `nbecrit` entry
number, `nbligne` line, `type` 0 entry · 1 depreciation · 2 opening · 4 VAT return), `ccompt00001`
accounts, `cjourn00001` journals, `mexerc00001` fiscal years (end date only), `immobi00001` /
`ifamil00001` fixed assets and families (method 0 linear, 1 declining). Balances aren't stored:
COGILOG computes them from `cligne`.

## Setup

```sh
pnpm install && pnpm build
cp .env.example .env   # COGILOG_USER / COGILOG_PASSWORD
```

The login role must exist on the cluster. Create it once as a superuser. The apps' own `jbo` password is computed at
runtime, so bootstrap through a temporary local `trust` line in `data/pg_hba.conf` (`pg_ctl reload`), run
`create role mcp login superuser password '…'`, then restore `pg_hba.conf` and reload again.

MCP client config:

```json
{ "mcpServers": { "cogilog": { "command": "node", "args": ["/path/to/mcp-cogilog/dist/cli.js"] } } }
```

The server reads `.env` from the working directory, then from the package folder.

| Variable                                             | Default                                                 |                                                       |
| ---------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------- |
| `COGILOG_USER` / `COGILOG_PASSWORD`                  |                                                         | PostgreSQL login (required for everything but status) |
| `COGILOG_ALLOW_WRITES`                               | off                                                     | register the write tools                              |
| `COGILOG_AUTOSTART`                                  | on                                                      | start the engine on first use                         |
| `COGILOG_DETECTION`                                  | on                                                      | start COGILOGDetection with the engine                |
| `COGILOG_DOSSIER`                                    | the only company                                        | 5-digit table suffix                                  |
| `COGILOG_ROOT`                                       | `/Users/Shared/COGILOG`                                 | engine folders                                        |
| `COGILOG_ENGINE_VERSION`                             | newest installed                                        | e.g. `17`                                             |
| `COGILOG_APPS_DIR`                                   | `/Applications/COGILOG`                                 | where the apps live                                   |
| `COGILOG_HOST` / `COGILOG_PORT` / `COGILOG_DATABASE` | `127.0.0.1` / `64998` / `serveur`                       |                                                       |
| `COGILOG_BACKUP_DIR` / `COGILOG_BACKUP_KEEP_DAYS`    | `~/Library/Application Support/COGILOG/pg-dumps` / `40` |                                                       |
| `COGILOG_LOG_FILE`                                   | `~/Library/Logs/COGILOG/postgres.log`                   | pg_ctl output (postgres itself logs to syslog)        |
| `COGILOG_MAX_ROWS`                                   | `500`                                                   | row cap for query results                             |

`node --import tsx scripts/smoke.ts` calls every read tool against the live database.
