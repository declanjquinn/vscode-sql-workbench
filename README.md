# SQL Workbench

A VS Code client for MySQL, MariaDB and PostgreSQL. Browse schemas and tables, run SQL, and view, edit or export results.

This README describes what the extension does to a server you connect it to, so you can decide whether to point it at a
production database. Each statement here describes the current code; the source file is named where it helps.

## Connections and transport

A connection profile stores the engine, host, port, user, default schema (MySQL/MariaDB) or database (PostgreSQL), TLS
settings and a Production choice. A profile has no Production setting until you choose one, and it cannot connect until
you do. Changing the host, port, user, TLS settings or database clears the choice, so a changed target needs a new
answer. Add Connection tests the connection before saving it.

Transport rules (`requireApprovedTransport` in `src/operation-target.ts`, `open` in `src/drivers.ts`):

- **Local endpoints** are a Unix socket path, `localhost`, `::1` or a `127.x` address. Everything else is remote.
- **TLS** is on by default for remote hosts. A remote connection without TLS is refused.
- **Production TCP** connections require TLS even on a local address, because a local port can be an SSH tunnel or a
  proxy. A production Unix socket needs an explicit SSL choice. Without TLS it may only use an empty password.
- **Verification**: TLS always checks the certificate chain and the host name. MySQL/MariaDB connections pass
  `verifyIdentity` to mysql2. PostgreSQL connections use `rejectUnauthorized` and Node's host name check.
- **IP addresses and forwarded ports**: for a MySQL/MariaDB host given as an IP address, enter the DNS name on the
  server certificate as the *TLS certificate hostname*. When that name differs from the host, the TCP connection goes
  to the host and port while TLS verifies the certificate name. The PostgreSQL driver does the same. MySQL/MariaDB TLS
  over a Unix socket is refused.
- **Private CA**: you can choose a PEM file, see its SHA-256 fingerprint and approve it. On every connection the file
  is read again (at most 1 MiB, regular files only) and must still match the approved fingerprint. It is then the only
  trusted issuer. MySQL/MariaDB connections with a private CA are refused while the VS Code settings
  `http.experimental.systemCertificatesV2` and `http.systemCertificates` are both on, because those settings add every
  OS root to the connection.
- MySQL compression is not supported.

Passwords are kept in VS Code SecretStorage, never in settings or profile files. Each saved password is bound to the
engine, host, port, user, TLS settings and CA fingerprint it was entered for. If any of these change, the password must
be entered again. The other profile fields are stored as files in the extension's global storage.

## Production profiles

Marking a profile **Production** does the following:

- Statements that may change data ask for confirmation before they run (see *Statement guards*). The confirmation names
  the connection, host and port, TLS certificate name, configured login, and the current database (MySQL/MariaDB) or
  database and schema (PostgreSQL). For MySQL/MariaDB, the current database is read from the server, not from local
  state: through a second session where Performance Schema allows it, otherwise on the SQL session itself (see
  *Degraded servers*). After you approve, the target is read again before dispatch. If it changed, the statement is
  not sent.
- MySQL/MariaDB statements that may implicitly commit earlier work (DDL, `LOCK TABLES`, `SET autocommit = 1`, `CALL`
  and others, per `mayImplicitlyCommit` in `src/sql.ts`) carry a warning in the confirmation.
- Query History hides production SQL text and server messages unless `dbClient.recordProductionSql` is on. Recognised
  credential statements are always hidden.
- If a failed MySQL/MariaDB write may have partly applied (nontransactional tables, routines), the next write to that
  endpoint must first be acknowledged. The marker survives a VS Code restart.
- Grid Apply is limited to 12 changes per batch, shows each statement with its values, and requires the stronger table
  proof described under *Editing results in the grid*.
- **PostgreSQL**: unless the profile's *PostgreSQL session mode* is set to *Verified direct or isolated session pool*,
  a production PostgreSQL profile only runs statements that need no confirmation, plus `ROLLBACK`/`ABORT`. Query tabs
  bound to a schema and grid edits are refused. This prevents a transaction-pooling proxy from running a confirmed
  statement on a different backend than the one checked.
- The status bar turns to the warning colour and shows `Production`.

It does **not**:

- make the session read-only, wrap statements in a transaction, or restrict what a confirmed statement can do. The login
  keeps all of its privileges. Use a login with only the grants you need.
- check privileges, row counts or query plans before asking.
- protect against other clients, or against a non-production profile that points at the same server. A profile marked
  No asks only before high-risk SQL (see *Statement guards*) and runs everything else without asking.

### Statement guards

Classification is lexical (`readsOnly` and `requiresProductionConfirmation` in `src/sql.ts`) and errs towards asking.
On a production profile, only these run without a confirmation:

- `SHOW ...`, and `USE ...` on MySQL/MariaDB;
- a `SELECT` whose select list contains only literals, such as `SELECT 1` or `SELECT 'a' AS x, NULL`.

Everything else asks first. That includes every `SELECT` that reads a table, because a view or function can run code.
It also includes any statement with a parenthesis other than a CTE body, a locking clause (`FOR UPDATE`,
`LOCK IN SHARE MODE`), `INTO`, a MySQL `:=` assignment, a MariaDB `.nextval`, and any text the lexer cannot read with
certainty. Select Rows on a production profile therefore asks too.

On any profile, refreshing a result whose statement is not read-only asks before re-running it. Run All refuses a
script whose statement boundaries are uncertain, for example after a stored program without `DELIMITER`.

**High-risk SQL** (`highRiskReason` in `src/sql.ts`) is an `UPDATE` or `DELETE` with no top-level `WHERE`, any
`TRUNCATE`, or any `DROP`. A `LIMIT`, a join condition, or a `WHERE` inside a subquery does not count as a `WHERE`.
MySQL/MariaDB `DROP TEMPORARY ...` is exempt.

- On a Production profile, the usual confirmation opens with the reason.
- On any other profile, Run Statement, Run Selection or All (once for each such statement in a batch) and Refresh show
  a confirmation with the connection, host, login, database and the exact SQL before anything is sent. Other
  statements on those profiles still run without a prompt.
- SQL the lexer cannot fully read (backslash escapes in strings, MySQL `/*! */` comments, several statements in one
  run) is treated as high-risk if it contains any of those four keywords.
- Not inspected: SQL run indirectly through `CALL`, `DO`, `EXECUTE`, functions or triggers; `MERGE`;
  `ALTER TABLE ... DROP COLUMN`; and a `WHERE` that matches every row, such as `WHERE 1 = 1`.

## How statements run

- **One statement per dispatch.** Run All splits the text and sends statements one at a time, each with its own
  confirmation where required, and stops at the first error. mysql2 runs with `multipleStatements: false`. PostgreSQL
  statements are sent on the extended protocol, which accepts one statement.
- **Autocommit is left at the server default.** The extension never sets it. `BEGIN`, `COMMIT` and `ROLLBACK` are yours.
  Grid Apply is the exception (see below).
- **Sessions.** SQL files without a bound target share one session per connection. A *Shared SQL session* note in
  confirmations shows that other editors share its transaction. A query tab opened from the Schemas view (New Query,
  Select Rows) is bound to a connection and schema by a `-- SQL Workbench bound query <token>` line and gets its own
  session. Schema browsing, completion and grid checks use separate metadata sessions, so they never touch your
  transaction or diagnostics. Those sessions cap lock waits at 5 seconds and statements at 5 seconds (MySQL
  `max_execution_time`, MariaDB `max_statement_time`, PostgreSQL `statement_timeout` in a `BEGIN READ ONLY`
  transaction).
- **Lost connections.** A dropped session is not silently replaced. The next run reports once that the connection was
  lost and that its transaction and session settings did not carry over, and refuses to run. Only the run after that
  opens a new session. A statement whose outcome is unknown, for example after a network failure, is reported the same
  way. Closing a query tab, saving it under a new name, or reloading VS Code ends its session, and the next run in that
  file reports it. Both drivers enable TCP keepalive after 10 seconds so a silently dead connection is noticed.
- **Rollbacks.** A MySQL/MariaDB deadlock, full lock table or snapshot conflict rolls back the whole transaction. A lock
  wait timeout may too, unless `innodb_rollback_on_timeout` was read as `OFF`. The next statement on that session must
  first be acknowledged.

### Session limits and cancellation

- **Row limit** (`dbClient.rowLimit`, default 1000, 0 for none): each result shows at most this many rows. Later rows
  are discarded and the history entry says so. For a single statement that `readsOnly` accepts, the server also stops:
  PostgreSQL fetches one row past the limit and closes the portal. MySQL/MariaDB stop with `KILL QUERY` only when the
  profile's *Query cancellation* is set to *Verified cancellation routing*. Otherwise the server runs the read to the
  end and sends every row, the rest are dropped, and the history entry says "The server still sent every row"; add
  `LIMIT` to stop it on the server. Select Rows adds `LIMIT 1000` and has its own per-tab limit. The extension does
  not set `sql_select_limit`: it would also cut `SELECT ... INTO OUTFILE` and `SHOW` output short, and setting it
  around each read would reset `ROW_COUNT()` and, on MySQL, clear `SHOW WARNINGS`.
- **Result budget**: all results of one Run share an 8 MiB budget (`src/result-budget.ts`). It is measured as estimated
  in-memory size, not wire bytes. When it is reached, later rows are dropped (*batch data limit 8 MiB*). A result whose
  column metadata alone exceeds it is discarded. MySQL/MariaDB responses may declare at most 10,000 column or
  parameter definitions and 2 MiB of field metadata per command, or the session is closed.
- **Wire limit** (`src/mysql-packet-limit.ts`, `src/postgres-connection.ts`): this bounds a single row, not a result.
  A MySQL/MariaDB result row must fit in one protocol packet (16 MiB - 2 bytes, including each column's length
  prefix). A larger row is skipped as it arrives and never buffered. The result keeps the rows before it and drops
  that row and all later rows, the history entry says a row exceeded the wire limit, and the session, its open
  transaction and its settings are kept. Select large columns with a length cap, such as `LEFT(body, 1000000)`. Any
  other MySQL/MariaDB packet over 16 MiB, and any PostgreSQL message over 16 MiB, still closes the session, and the
  server then rolls back its open transaction.
- **Stop**: PostgreSQL sends a cancel request. Each MySQL/MariaDB profile records what Stop does, and a new or edited
  profile must choose. *Verified cancellation routing* opens a helper session, confirms that the target thread carries
  this session's connection attribute, and runs `KILL QUERY`, so the statement stops and your session and transaction
  stay open. If that takes more than 10 seconds, the connection is closed. *Close this session only* closes the
  connection. **The server may still finish and commit a statement whose connection was closed**, and any open
  transaction is rolled back. A second Stop always closes the connection. Profiles saved before this choice existed
  keep closing the session, and say so once per window the first time you run SQL on one.
- **Lock waits (MySQL/MariaDB)**: a statement waiting for a metadata lock, such as `ALTER TABLE` on a busy table,
  blocks every later query on that table, and the server default wait is a year on MySQL and a day on MariaDB. When a
  SQL session opens (the shared session or a query tab's own), the extension lowers `lock_wait_timeout` to
  `dbClient.lockWaitTimeout` seconds (default 10) if the server allows a longer wait. A statement that cannot get its
  lock in time fails with "Lock wait timeout exceeded" and the history entry explains the limit. To wait longer in one
  session, run `SET SESSION lock_wait_timeout = <seconds>`. Row-lock waits still follow the server's
  `innodb_lock_wait_timeout`. PostgreSQL lock waits on your sessions are the server's.

## Server requirements and grants

**MySQL/MariaDB.** On connect, the driver reads `@@hostname`, `@@port` and `@@server_id`, and
`SHOW GLOBAL VARIABLES LIKE 'innodb_rollback_on_timeout'`. Each session sends a connection attribute
`dbclient_session=<random UUID>`. Several checks find the original session from a second session with the same login,
and require that second session to reach the same `@@hostname`/`@@port`/`@@server_id`:

| Check | Reads | Used for |
| --- | --- | --- |
| `schemaForConfirmation` | `information_schema.processlist` (own threads are visible without `PROCESS`) joined to `performance_schema.session_account_connect_attrs` (`PROCESSLIST_ID`, `ATTR_NAME`, `ATTR_VALUE`) | the database shown in MySQL/MariaDB confirmations without touching your session, and the identity check before a verified `KILL QUERY` |
| `verifySessionCharset` | `performance_schema.threads` (`THREAD_ID`, `PROCESSLIST_ID`), `session_account_connect_attrs`, `performance_schema.variables_by_thread` (`THREAD_ID`, `VARIABLE_NAME`, `VARIABLE_VALUE`) | any SQL containing non-ASCII characters, on every profile |
| `pinResultTable` | `session_account_connect_attrs`, then `information_schema.INNODB_TABLES`/`INNODB_COLUMNS` (MariaDB and MySQL 5.7: `INNODB_SYS_TABLES`/`INNODB_SYS_COLUMNS`) in a `START TRANSACTION READ ONLY` | proving the table behind an editable result |

Performance Schema is needed for the full feature set; *Degraded servers* describes what happens without it. MariaDB
ships with it off (`performance_schema=ON` in the server config). The login needs `SELECT` on the columns listed above. `test/integration/mysql-init.sql` grants these Performance Schema
columns, and nothing broader, to a restricted fixture user. MySQL and MariaDB show the InnoDB `information_schema`
tables only to logins with the global `PROCESS` privilege, so without it results are not proven and grids on
production or remote profiles stay read-only. When a profile is saved as
Production, the connection test runs `schemaForConfirmation` and warns if it fails.

**PostgreSQL.** No special grants. Metadata comes from `pg_catalog` and `information_schema`. Stop opens a connection
to the same endpoint and sends the protocol cancel request. Set *PostgreSQL session mode* to *Verified* only for a
direct server or a pool that gives each client its own backend and resets it before reuse.

### Degraded servers

- Without the `session_account_connect_attrs` access above (Performance Schema off or restricted, or a proxy that
  hides the session), a MySQL/MariaDB confirmation reads the database on the SQL session itself with
  `SELECT CAST(DATABASE() AS BINARY)`: once before the confirmation and again just before the statement is sent, and
  the statement is refused if the two differ. The confirmation says when this happened. The database shown is still
  the one that session runs the statement in, but the previous statement's `ROW_COUNT()` and `FOUND_ROWS()`, and on
  MySQL its warnings, are replaced, even if you cancel. Statements that need no confirmation are not affected.
- Still unavailable without that access: Stop with verified routing cannot confirm the target and closes the
  connection instead, and production or remote result grids are read-only. The connection test warns about this
  before saving a Production profile.
- Without `performance_schema.variables_by_thread`, any SQL containing a non-ASCII character is refused. MariaDB does
  not provide this table, so non-ASCII SQL is always refused on MariaDB. The session must also use `utf8mb4` for the
  client, connection and results character sets.
- A server or proxy that sends more than 16 KiB in the two connect-time checks has the session closed. Oversized rows
  are described under *Wire limit* above.

## Editing results in the grid

A result is editable only when all of the following hold (`editTarget`, `ensureMySqlTable` and `applyEdits` in
`src/drivers.ts`):

- it comes from a plain `SELECT` of named columns or `*` from one table, with at most `WHERE`, `ORDER BY`, `LIMIT`,
  `OFFSET` or `FETCH`, and was read on the session that will apply the edits;
- it includes every primary key column, and no column appears twice;
- **MySQL/MariaDB**: the table is a base table (not a view or temporary table) whose engine reports
  `TRANSACTIONS = YES` (InnoDB), has no triggers, and has a primary key in a character set that cannot show two keys
  the same. The result has no `FLOAT` column, and has `TIMESTAMP` columns only when `time_zone` is a fixed offset. The
  session's character sets are `utf8mb4`, the session and server are not read-only, and no `LOCK TABLES` is held.
  Binary, `GEOMETRY` and `VECTOR` cells are read-only.
- **MySQL/MariaDB on a production or remote profile**: the table's InnoDB id and column signatures were captured by
  `pinResultTable` while the `SELECT` ran, the schema and table names are ASCII letters, digits and `_`, and the login
  has an explicit `TRIGGER` grant covering the table (`SHOW GRANTS`, no partial revokes).
- **PostgreSQL**: the profile's session mode is *Verified*, or the `SELECT` ran inside an open read-committed
  transaction, so the table's catalog version can be checked on the same backend. The table is an ordinary table
  without inheritance children, partitions or rewrite rules. The primary key has a type that can be matched exactly
  from its text (no floating point). `extra_float_digits` and `DateStyle` cannot show two keys the same, the
  transaction is read-write, and `client_encoding` is UTF8.
- Deleting rows also requires the result to contain every column of the table.

Apply runs on the result's session. On an idle session it opens its own transaction and commits. Inside your open
transaction it uses a savepoint and leaves the changes pending until you commit. Before each update or delete it
re-reads the row with `FOR UPDATE` and stops if any shown value changed. Each statement must affect exactly one row. A
MySQL/MariaDB warning (a truncated or converted value) rolls the batch back. Lock waits are capped at 5 seconds
(PostgreSQL also caps statements at 10 seconds) and the whole Apply at 30 seconds. Session settings are restored
afterwards. If the outcome cannot be confirmed, the grid is frozen and the next run on that connection reports it.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `dbClient.rowLimit` | `1000` | Maximum rows kept per result; stops simple reads on the server only where described above. `0` disables the cap. Set Row Limit changes it. |
| `dbClient.lockWaitTimeout` | `10` | Seconds a MySQL/MariaDB SQL session may wait for a metadata lock. `0` keeps the server's value. Applies to sessions opened afterwards. Machine-scoped. |
| `dbClient.recordProductionSql` | `false` | Keep SQL text and server messages in Query History for Production profiles. Machine-scoped. |

Per-profile settings: Use SSL (with optional CA file and TLS certificate hostname), Production, *Query cancellation*
(MySQL/MariaDB) and *PostgreSQL session mode*. Choose the verified options only for a direct server, or for a proxy whose
session routing you have checked. Check them again after proxy changes.

## Known limits and test coverage

- **Tested server versions.** `npm run test:db` runs the driver suite on MySQL 8.4, MariaDB 11.8 and PostgreSQL 16.
  `npm run test:db:versions` runs the same suite on three more pairs: MySQL 8.0 with MariaDB 10.11, MySQL 5.7 with
  MariaDB 10.6, and MySQL 26.10 with MariaDB 11.4. Images are pinned by digest in `test/integration/compose.yml` and
  `test/integration/versions.sh`. Other versions and managed services (RDS, Aurora, Cloud SQL, Azure) are not tested.
- **Proxies are not tested for MySQL/MariaDB.** ProxySQL, RDS Proxy and MaxScale can multiplex client sessions over
  shared backend connections, and the thread id a client sees is the proxy's. The session-identity checks above exist
  for this case: they require the backend thread to carry this session's random `dbclient_session` attribute. A
  one-off manual check through ProxySQL 3.0.13 in front of MySQL 8.4 found that ProxySQL does not pass connection
  attributes to the backend. As a result, non-ASCII SQL was refused, results could not be proven for grid edits, and
  Stop closed the connection instead of sending `KILL QUERY`. That check predates the on-session fallback described
  under *Degraded servers*: production confirmations behind such a proxy now read the database on the SQL session
  instead of being refused, which relies on the proxy keeping one client connection's default database consistent
  across its statements. No test covers that combination, and RDS Proxy and MaxScale were not tried. For PostgreSQL, `npm run test:release` checks PgBouncer session
  and transaction pooling.
- **mysql2 is pinned exactly** (3.26.0). The driver patches mysql2 private members to enforce the wire, field-metadata
  and warning checks. `test/mysql2-internals.test.cjs` fails if an upgrade moves them, and `limitMySqlPackets` refuses
  to connect if its hooks are missing.
- Statement classification is lexical and conservative. It can ask for statements that only read, and it does not
  understand stored program bodies.
- Stop without verified cancellation, or after a failed cancel, closes the connection, and the statement may still
  commit.

## Running the tests

Use Node.js 22.18.0 or newer.

```sh
npm run check            # TypeScript type check
npm test                 # unit tests, no database
npm run test:db          # driver suite on disposable MySQL 8.4, MariaDB 11.8 and PostgreSQL 16 containers (Docker)
npm run test:db:versions # the same suite on each pinned older MySQL/MariaDB pair
VSCODE_BIN=/path/to/code npm run test:vscode  # packaged VSIX in a real VS Code host (see test/vscode/README.md)
npm run test:release     # release gate; set PGBOUNCER_BIN to include the PgBouncer acceptance test
```

`test/integration/run.sh` starts a uniquely named Compose project with generated TLS files and per-run credentials,
binds only to `127.0.0.1`, and removes everything afterwards. To run against fixtures you keep running, start them with
`test/integration/start.sh` and pass the printed environment file to `run.sh`. To try another server image, set
`DBCLIENT_TEST_MYSQL_IMAGE` or `DBCLIENT_TEST_MARIADB_IMAGE` for `run.sh`.
