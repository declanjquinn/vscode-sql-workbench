# SQL Workbench

A VS Code client for MySQL, MariaDB and PostgreSQL. Browse schemas and tables, run SQL, and view, edit or export results.

### Production MySQL checklist

1. Verify the extension ID and package on the machine running the [VS Code extension host](https://code.visualstudio.com/api/advanced-topics/extension-host).
   Use a trusted workspace, approved extensions and persistent profile storage. See *Connections and transport*.
2. Use a dedicated login with the smallest set of grants you need. For diagnostics, prefer a reporting replica
   with writes blocked on the server. Grant access to specific base tables or reviewed views. A
   [definer view can invoke a function with privileges beyond the reader's](https://dev.mysql.com/doc/refman/8.4/en/create-view.html).
3. Restrict network access to the approved route. [Require encrypted TCP connections on MySQL](https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html)
   with `REQUIRE SSL` or an equivalent server rule. Verify the TLS hostname and any private CA with the database owner.
4. Choose **Production → Yes** for read-only access. Rehearse the same grants and route on staging, including after
   a planned failover. Check the authenticated MySQL account and roles against the intended grants. Production table
   reads need a second connection that can independently identify the SQL session. See *Managed MySQL staging check*.
5. Restart VS Code and verify the saved target, login and read-only status. Resolve any unexpected recovery or
   storage warning before using real data. Leave `dbClient.recordProductionSql` off. Clear results and disconnect
   when finished. Apply your data retention policy to saved SQL, copied results and exports separately.
6. Use selective indexed filters and an explicit SQL `LIMIT`. Even a [limited query can sort many rows](https://dev.mysql.com/doc/refman/8.4/en/limit-optimization.html).
   Check the production timeout in *Session limits and cancellation*.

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
  It must then be a socket, not a link, in a directory that other accounts cannot change, and its owner must be
  root, you, or an account you approve when you choose Production in Edit Connection. Every connection checks this again.
- **Verification**: TLS always checks the certificate chain and the host name. MySQL/MariaDB connections pass
  `verifyIdentity` to mysql2. PostgreSQL connections use `rejectUnauthorized` and Node's host name check.
- **IP addresses and forwarded ports**: for a MySQL/MariaDB host given as an IP address, enter the DNS name on the
  server certificate as the *TLS certificate hostname*. When that name differs from the host, the TCP connection goes
  to the host and port while TLS verifies the certificate name. You can also specify the certificate name for
  a DNS endpoint. Changing the host, port or engine clears the previous override. Check the address and certificate
  name shown before supplying a password. PostgreSQL also supports IP certificates. MySQL/MariaDB TLS over a Unix
  socket is refused.
- **Private CA**: you can choose a PEM file, see its SHA-256 fingerprint and approve it. On every connection the file
  is read again (at most 1 MiB, regular files only) and must still match the approved fingerprint. It is then the only
  trusted issuer. MySQL/MariaDB connections with a private CA are refused while the VS Code settings
  `http.experimental.systemCertificatesV2` and `http.systemCertificates` are both on, because those settings add every
  OS root to the connection.
- MySQL compression is not supported.

Passwords are kept in VS Code SecretStorage, never in settings or profile files. Each saved password is bound to the
engine, host, port, user, TLS settings and CA fingerprint it was entered for. If any of these change, the password must
be entered again. The other profile fields are stored as files in the extension's global storage.

**Delete Connection** removes and checks all known password versions for that profile in this extension's
SecretStorage, including on Windows and volumes where directory sync is unavailable. This is irreversible even if
storage recovery brings a profile back. Ordinary profile edits may still retain previous credentials until the
new settings are confirmed on disk. If removal cannot be verified, reload VS Code to retry cleanup and rotate
or revoke the affected password on the server.

**Packages and migration.** SecretStorage and global storage belong to the extension ID
`declanjquinn.vscode-sql-workbench`. For published releases, verify the exact download with
`gh attestation verify <package.vsix> --repo declanjquinn/vscode-sql-workbench` before installation. For local
acceptance builds, run `sha256sum --check --strict dist/tested-vsix.sha256` in the checkout to check that the file
matches the local test run. A local checksum alone cannot establish who published a package. Avoid unverified
Marketplace updates with the same ID.

Earlier builds used `local.vscode-sql-workbench`. Remove old connections in the old extension, uninstall it,
then install the verified package and recreate the profiles. The new ID cannot delete passwords held by the old
extension. Old builds may have kept credentials after deletion. Rotate or revoke those credentials on the server.

## Production profiles

**MySQL and MariaDB access.** Existing production profiles and new profiles marked **Yes** default to read-only. MariaDB
profiles gained this mode later than MySQL ones: one saved as **Yes** becomes read-only until you allow confirmed writes.
The status bar shows **Production · Read-only**. The driver sets and checks
[READ ONLY on the session](https://dev.mysql.com/doc/refman/8.4/en/set-transaction.html) before use, and sets it again before
each statement that can run server code, because a function can clear it for later statements. On MySQL that also
clears the previous statement's warnings, so read them with `SHOW WARNINGS` first.
The editor permits reporting SELECTs, including aggregates and read-only CTEs, simple SHOW and USE, and ROLLBACK.
It refuses writes, locking reads, SELECT INTO, session changes such as SET, optimizer hints and ambiguous SQL.
Results stay read-only and skip grid-edit metadata checks. Keep the server login restricted even in this mode.

For maintenance on a verified direct or session-pinned route, **Edit Connection → Production → Yes, allow confirmed writes**
enables the existing confirmations and grid checks. This requires successful session verification when testing the profile.
The choice applies to one login, endpoint, TLS identity and database. Switching modes retires open sessions.
Finish any pending work first. The ordinary **Yes** choice returns to reporting mode. If the extension cannot
verify profile storage, write approval expires when the reviewing host closes. The next host defaults to read-only.

Production refuses a MariaDB server saved as MySQL, or the reverse, because their limits and identity checks differ.
The driver verifies `CURRENT_USER()` on the original connection, refuses a username that differs from the configured login,
and reads `CURRENT_ROLE()` on MariaDB and on MySQL 8 and later. Statement and grid approvals show the authenticated account and
the [roles active at login](https://dev.mysql.com/doc/refman/8.4/en/roles.html). Later role changes in write mode
can change effective privileges. The extension avoids running identity probes between user statements because
they would replace diagnostics. Each helper must agree on server identity, account and login roles.

Marking a profile **Production** does the following:

- Statements that may change data ask for confirmation before they run (see *Statement guards*). The confirmation names
  the connection, host and port, TLS certificate name, configured login, and the current database (MySQL/MariaDB) or
  database and schema (PostgreSQL). For MySQL/MariaDB, a separate session verifies the current database and session
  identity through Performance Schema before and after confirmation. If verification fails or the target changes,
  the statement is refused. Rollback remains available (see *Degraded servers*).
- A saved profile change during a run stops further statements, even if another window switches Production off and
  back on. If a profile was edited, run the query from the editor again before refreshing or applying an old result.
- MySQL/MariaDB statements that may implicitly commit earlier work (DDL, `LOCK TABLES`, `SET autocommit = 1`, `CALL`
  and others, per `mayImplicitlyCommit` in `src/sql.ts`) carry a warning in the confirmation.
- With *Close this session only* as the Stop choice, a MySQL/MariaDB `INSERT`, `UPDATE`, `DELETE`, `REPLACE` or `LOAD DATA` is refused
  unless a transaction is open or autocommit is off (`mysqlAutocommitWrite` in `src/sql.ts`). Outside a transaction the server
  would finish and commit the write after Stop or a timeout. Inside one, closing the session rolls it back. No
  transaction can hold DDL or a routine that commits, so those confirmations carry a warning instead. A `SELECT`
  that calls a writing function is not recognised.
- Query History hides production SQL text and server messages unless `dbClient.recordProductionSql` is on.
  Recognised credential statements stay hidden. Numeric write counts, including zero, remain visible when available.
- Disconnect clears that connection's production result tabs and drafts in this window. Deleting the profile
  or replacing its target or credentials clears them across windows sharing that storage. Closing a SQL tab or
  losing a network connection can leave results available. Use Clear Query Results to remove them. Query History,
  saved SQL documents and exported files have separate lifecycles.
- If a failed or interrupted MySQL/MariaDB query may have partly applied, you must acknowledge it before the
  next potentially effectful query or grid write to that endpoint. This includes reading a view that can run
  server code. The marker survives a VS Code restart.
- Grid Apply is limited to 12 changes per batch, shows each statement with its values, and requires the stronger table
  proof described under *Editing results in the grid*.
- **PostgreSQL**: unless the profile's *PostgreSQL session mode* is set to *Verified direct or isolated session pool*,
  a production PostgreSQL profile only runs statements that need no confirmation, plus `ROLLBACK`/`ABORT`. Query tabs
  bound to a schema and grid edits are refused. This prevents a transaction-pooling proxy from running a confirmed
  statement on a different backend than the one checked.
- The status bar turns to the warning colour and shows `Production`.

Production confirmations do not audit grants, estimate affected rows, check plans or wrap statements in a transaction.
MySQL and MariaDB profiles with confirmed writes and PostgreSQL profiles retain the login's normal access.
Other clients and profiles have their own settings. A profile marked **No** asks only before high-risk SQL.

### Statement guards

Classification is lexical (`readsOnly` and `requiresProductionConfirmation` in `src/sql.ts`) and errs towards asking.
On a production profile, only these run without a confirmation:

- `SHOW ...`, and `USE ...` on MySQL/MariaDB;
- a `SELECT` whose select list contains only literals, such as `SELECT 1` or `SELECT 'a' AS x, NULL`.

Other permitted statements ask first. That includes every `SELECT` that reads a table, because a view or function can run code.
It also includes any statement with a parenthesis other than a CTE body, a locking clause (`FOR UPDATE`,
`LOCK IN SHARE MODE`), `INTO`, a MySQL `:=` assignment, a MariaDB `.nextval`, and any text the lexer cannot read with
certainty, such as a MariaDB MSSQL-mode `[bracket]` name. Select Rows on a production profile therefore asks too.

On any profile, refreshing a result whose statement is not read-only asks before re-running it. Run All refuses a
script whose statement boundaries are uncertain, for example after a stored program without `DELIMITER`.

**High-risk SQL** (`highRiskReason` in `src/sql.ts`) is:

- an `UPDATE` or `DELETE` with no top-level `WHERE`. A `LIMIT`, a join condition, or a `WHERE` inside a subquery does not count;
- an `UPDATE` or `DELETE` whose `WHERE`, or one side of an `OR` in it, names no column (`1 = 1`, `TRUE`) or compares a column to
  itself;
- any `TRUNCATE` or `DROP`, except MySQL/MariaDB `DROP TEMPORARY ...`;
- an `ALTER TABLE` that drops a column or partition, truncates a partition or discards a tablespace. Dropping an index, key,
  constraint or default is not;
- `CALL`, `EXECUTE` and a PostgreSQL `DO` block, because the SQL they run is not inspected.

- On a Production profile, the usual confirmation opens with the reason.
- On any other profile, Run Statement, Run Selection or All (once for each such statement in a batch) and Refresh show
  a confirmation with the connection, host, login, database and the exact SQL before anything is sent. Other
  statements on those profiles still run without a prompt.
- SQL the lexer cannot fully read (backslash escapes in strings, MySQL `/*! */` comments, MariaDB `[bracket]` names,
  several statements in one run) is treated as high-risk if it contains `UPDATE`, `DELETE`, `TRUNCATE` or `DROP`.
- Not recognised: SQL run through functions, triggers or a MySQL/MariaDB `DO`; `MERGE`; `ALTER TABLE` type changes that
  truncate values; and a `WHERE` that names a column and still matches every row, such as `WHERE id > 0`.

## How statements run

- **One statement per dispatch.** Run All splits the text and sends statements one at a time, each with its own
  confirmation where required, and stops at the first error. mysql2 runs with `multipleStatements: false`. The server
  reads that setting from the part of the handshake sent before TLS, so a MySQL/MariaDB TLS session is used only after
  the server rejects the entire two-statement check with parse error 1064 and SQLSTATE `42000`. Any preceding
  result or other error closes the connection. PostgreSQL uses the extended protocol, which accepts one statement.
- **Autocommit is left at the server default.** Where the profile allows transaction management, you control
  `BEGIN`, `COMMIT` and `ROLLBACK`. Grid Apply is the exception (see below).
- **Open transactions.** The status bar shows *Open transaction* while the current SQL session has one, and names the
  editor to return to when it belongs to another session. A script that ends early, because a statement failed, you
  cancelled a confirmation or you pressed Stop, leaves its transaction open and says so. The extension never commits
  or rolls it back for you. MySQL and MariaDB errors carry no transaction status, so after an error that may have
  ended the transaction the status bar says *Transaction may be open* until the next successful statement.
  After `LOCK TABLES` or `FLUSH TABLES … WITH READ LOCK` it says *Tables locked* until `UNLOCK TABLES` or the end of
  the session. `GET_LOCK`, `HANDLER`, `LOCK INSTANCE` and `BACKUP` locks are not tracked.
- **Lost networks.** If the network disappears without closing the connection (a sleeping laptop, a dropped VPN), a
  MySQL/MariaDB server keeps the session, its open transaction and its locks until its own `wait_timeout` or TCP
  keepalive ends it, which can take hours. Commit or roll back before leaving. To shorten it for one session, run
  `SET SESSION wait_timeout = <seconds>`, which also ends that session after the same idle time while connected.
- **Idle production sessions.** SQL Workbench closes a production session that ran nothing for
  `dbClient.productionIdleMinutes` minutes (default 15, `0` turns it off). This never ends unfinished work: a session
  stays open while the server reports an open transaction or autocommit off, while the transaction state is unknown,
  after `LOCK TABLES`, `GET_LOCK`, `HANDLER`, `XA`, `LISTEN` or a PostgreSQL advisory lock, while a command runs or
  waits for your answer, and while its grid has unapplied edits. Locks taken inside a routine or a prepared statement
  are not detected. Grids from a closed session become read-only until you run the query again. After plain reads the next
  run opens a new session by itself. After anything else it stops once and tells you that temporary tables, variables and
  settings such as `USE` are gone. The timer needs VS Code to be running and the network to be up.
- **Sessions.** SQL files without a bound target share one session per connection. A *Shared SQL session* note in
  confirmations shows that other editors share its transaction. A query tab opened from the Schemas view (New Query,
  Select Rows) is bound to a connection and schema by a `-- SQL Workbench bound query <token>` line and gets its own
  session. Schema browsing, completion and grid checks use separate metadata sessions, so they never touch your
  transaction or diagnostics. MySQL/MariaDB metadata sessions turn autocommit on, so they hold no lock between
  requests. Those sessions cap lock waits at 5 seconds and statements at 5 seconds (MySQL
  `max_execution_time`, MariaDB `max_statement_time`, PostgreSQL `statement_timeout` in a `BEGIN READ ONLY`
  transaction).
- **Lost connections.** A dropped session is not silently replaced. The next run reports once that the connection was
  lost and that its transaction and session settings did not carry over, and refuses to run. Only the run after that
  opens a new session. A statement whose outcome is unknown, for example after a network failure, is reported the same
  way. Closing a query tab, saving it under a new name, or reloading VS Code ends its session, and the next run in that
  file reports it. Both drivers enable TCP keepalive after 10 seconds so a silently dead connection is noticed.
- **Rollbacks.** A MySQL/MariaDB deadlock, full lock table or snapshot conflict rolls back the whole transaction. A lock
  wait timeout may too, unless `innodb_rollback_on_timeout` was read as `OFF`. A stored routine's handler can hide this
  or run its own `ROLLBACK`, so a `CALL`, `DO`, `EXECUTE` or compound block that fails inside an open transaction, or
  returns with it closed, counts the same way. The next statement on that session must first be acknowledged.

### Session limits and cancellation

- **Production timeout, MySQL and MariaDB** (`dbClient.mysqlProductionTimeoutSeconds`, default 30) sets the ceiling for the
  session's [max_execution_time](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html#sysvar_max_execution_time),
  preserving a shorter server value. MySQL applies it to eligible read-only SELECTs. On MariaDB it sets
  `max_statement_time`, which also undoes a long InnoDB write and keeps its transaction. A stored procedure can
  continue after one of its statements is interrupted. The editor also requests Stop
  after this duration (2 seconds later on MariaDB, so that the server's own limit acts first) for each
  dispatched statement, including writes. If cancellation has not finished after
  another 10 seconds, the extension closes the connection. Cancellation cannot guarantee rollback. Verify the
  outcome independently before retrying interrupted work.
- **Row limit** (`dbClient.rowLimit`, default 1000, 0 for none) caps displayed rows. With verified cancellation routing,
  production MySQL and MariaDB reporting sessions also request `KILL QUERY` when simple table reads exceed the limit.
  Other MySQL/MariaDB sessions only request automatic cancellation for statements exempt from production
  confirmation, such as simple `SHOW` queries. Views may have side effects. Without a successful stop, extra
  rows are discarded while the query runs. Select Rows adds `LIMIT 1000` and has its own per-tab
  limit. Use SQL `LIMIT` to bound the rows the server sends for other queries. PostgreSQL can fetch one extra row
  and close the portal for simple reads. The extension leaves `sql_select_limit` unchanged.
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
  this session's connection attribute, and runs `KILL QUERY`. Nontransactional changes can survive cancellation.
  If verification fails or the request takes more than 10 seconds, the connection is closed. *Close this session only* closes the
  connection. **The server may still finish and commit a statement whose connection was closed**, and any open
  transaction is rolled back. Production writes therefore need an open transaction with this choice. *Verified cancellation
  routing* does not require one, but falls back to closing the connection if the helper session cannot verify or reach the
  server, so an open transaction is still the safer way to write. A second Stop always closes the connection. Profiles saved before this choice existed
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
`SHOW GLOBAL VARIABLES LIKE 'innodb_rollback_on_timeout'`. A TLS session first sends `SELECT 1; SELECT 1`, which
the server must refuse. Each session sends a connection attribute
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
Production, the connection test runs `schemaForConfirmation`. A missing independent check blocks confirmed
MySQL writes and prompts before saving a restricted profile. Production also checks that the server's
`CONNECTION_ID()` matches the connection handshake, and compares `@@server_uuid` (MySQL) or `server_uid` (MariaDB versions that
have it) between sessions.

Keep `PROCESS` and `TRIGGER` off reporting accounts. The [MySQL privilege reference](https://dev.mysql.com/doc/refman/8.4/en/privileges-provided.html)
explains the additional visibility and trigger-management rights they grant. Restrict Performance Schema grants
to the columns needed. Review [thread visibility](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-threads-table.html)
and [session variable visibility](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-system-variable-tables.html)
before enabling the optional non-ASCII checks on shared servers.

**PostgreSQL.** No special grants. Metadata comes from `pg_catalog` and `information_schema`. Stop opens a connection
to the same endpoint and sends the protocol cancel request. Set *PostgreSQL session mode* to *Verified* only for a
direct server or a pool that gives each client its own backend and resets it before reuse.

### Degraded servers

- If a second connection cannot see the SQL session through `session_account_connect_attrs`, production
  MySQL/MariaDB refuses statements requiring a database check, including Select Rows, writes and COMMIT.
  Simple scalar checks, `SHOW WARNINGS` and `ROLLBACK` remain available. Reading the database on the SQL session
  would replace the user's `ROW_COUNT()`, `FOUND_ROWS()` and warnings, which can change a later write.
- A different server or a conflicting connection attribute stops verification. For a **non-production** profile
  with missing metadata visibility, a confirmation can still read the database on the SQL session itself.
  The confirmation discloses the resulting loss of diagnostics, even if you cancel.
- Without session visibility, verified Stop closes the connection and production or remote result grids are
  read-only. The connection test warns about missing visibility before saving a Production profile.
- Without `performance_schema.variables_by_thread`, any SQL containing a non-ASCII character is refused. MariaDB does
  not provide this table, so non-ASCII SQL is always refused on MariaDB. The session must also use `utf8mb4` for the
  client, connection and results character sets.
- A server or proxy that sends more than 16 KiB in the connect-time checks has the session closed. Oversized rows
  are described under *Wire limit* above.

## Editing results in the grid

A production MySQL or MariaDB reporting profile never offers grid edits. On other profiles a result is editable
only when all of the following hold (`editTarget`, `ensureMySqlTable` and `applyEdits` in
`src/drivers.ts`):

- it comes from a plain `SELECT` of named columns or `*` from one table, with at most `WHERE`, `ORDER BY`, `LIMIT`,
  `OFFSET` or `FETCH`, and was read on the session that will apply the edits;
- it includes every primary key column, and no column appears twice;
- **MySQL/MariaDB**: the table is a base table (not a view or temporary table) whose engine reports
  `TRANSACTIONS = YES` (InnoDB), has no triggers, and has a primary key in a character set that cannot show two keys
  the same and with no empty `ENUM` or `SET` member. Any `FLOAT` or spatial column (including `POINT`) makes the
  whole result read-only because the displayed values can lose precision or spatial reference information.
  `TIMESTAMP` columns require a fixed time zone offset. The session's character sets are `utf8mb4`, the session
  and server permit writes, and no `LOCK TABLES` is held. Binary and `VECTOR` cells are read-only.
  Apply checks `foreign_key_checks` and `unique_checks` on the writing session. It also checks
  `check_constraint_checks` on MariaDB and where the server exposes it. Disabled or unverifiable required
  checks stop Apply. The extension leaves those settings unchanged.
- **MySQL/MariaDB on a production or remote profile**: the table's InnoDB id and column signatures were captured by
  `pinResultTable` while the `SELECT` ran, the schema and table names are ASCII letters, digits and `_`, and the login
  has an explicit `TRIGGER` grant covering the table (`SHOW GRANTS`, no partial revokes).
- **PostgreSQL**: the profile's session mode is *Verified*, or the `SELECT` ran inside an open read-committed
  transaction, so the table's catalog version can be checked on the same backend. The table is an ordinary table
  without inheritance children, partitions or rewrite rules, in a schema owned by the table owner, the database owner,
  the current role or a superuser. The primary key has a type that can be matched exactly from its text (no floating
  point or `"char"`, and no text type when the database encoding is `EUC_JP`, `EUC_JIS_2004` or `EUC_TW`).
  `extra_float_digits` and `DateStyle` cannot show two keys the same, the transaction is read-write, and
  `client_encoding` is UTF8.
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
| `dbClient.rowLimit` | `1000` | Maximum rows kept per result. `0` disables the row cap. Use SQL `LIMIT` to bound MySQL/MariaDB table reads. |
| `dbClient.lockWaitTimeout` | `10` | Seconds a MySQL/MariaDB SQL session may wait for a metadata lock. `0` keeps the server's value. Applies to sessions opened afterwards. Machine-scoped. |
| `dbClient.mysqlProductionTimeoutSeconds` | `30` | Seconds per production MySQL or MariaDB editor statement, from 1 to 3600. Applies to newly opened sessions. Machine-scoped. |
| `dbClient.productionIdleMinutes` | `15` | Minutes before an unused production session closes. Never closes one with an open transaction. `0` turns it off. Machine-scoped. |
| `dbClient.recordProductionSql` | `false` | Keep SQL text and server messages in Query History for Production profiles. Machine-scoped. |

Per-profile settings: Use SSL (with optional CA file and TLS certificate hostname), Production, *Query cancellation*
(MySQL/MariaDB) and *PostgreSQL session mode*. Choose the verified options only for a direct server, or for a proxy whose
session routing you have checked. Check them again after proxy changes.

## Known limits and test coverage

- **Tested server versions.** `npm run test:db` runs the driver suite on MySQL 8.4, MariaDB 11.8 and PostgreSQL 16.
  `npm run test:db:versions` runs the same suite on three more pairs: MySQL 8.0 with MariaDB 10.11, MySQL 5.7 with
  MariaDB 10.6, and MySQL 26.10 with MariaDB 11.4. Images are pinned by digest in `test/integration/compose.yml` and
  `test/integration/versions.sh`. Local fixtures do not cover a provider's actual routing or failover configuration.
- **Proxies.** The release suite runs a direct reporting session and a real multiplexed ProxySQL fixture with TLS.
  It checks that a working proxy which cannot identify the original backend session is refused for production use.
  Switching off Production to connect would lose those controls. Rehearse the actual route before use, especially
  for RDS Proxy, Aurora, Cloud SQL, Azure and MaxScale. The PostgreSQL suite covers PgBouncer session and transaction pooling.
- **mysql2 is pinned exactly** (3.26.0). The driver patches mysql2 private members to enforce the wire, field-metadata
  and warning checks. `test/mysql2-internals.test.cjs` fails if an upgrade moves them, and `limitMySqlPackets` refuses
  to connect if its hooks are missing.
- Statement classification is lexical and conservative. It can ask for statements that only read, and it does not
  understand stored program bodies.
- Stop without verified cancellation, or after a failed cancel, closes the connection, and the statement may still
  commit.

### Managed MySQL staging check

Run `npm run test:mysql-staging` only against an approved staging deployment. This opt-in check opens two
verified TLS connections, checks the authenticated account, login roles and selected database, and verifies
the original session before and after `SELECT 1`. It uses no application data. Repeat after a planned failover.
It does not assess grants or certify future routing.

Provide the following environment variables with the prefix `DBCLIENT_STAGING_MYSQL_`. Have a secret manager
supply `PASSWORD` to the test process. Keep it out of command arguments, source files and logs.

| Suffix | Value |
| --- | --- |
| `HOST`, `PORT`, `DATABASE` | Staging TCP endpoint and database. Port defaults to 3306. |
| `USER`, `PASSWORD` | Dedicated staging reporting login. |
| `ACCOUNT`, `ROLES` | Expected `CURRENT_USER()` and `CURRENT_ROLE()` values from the database owner. Use `NONE` for no active roles on MySQL 8+. Omit `ROLES` on MySQL 5.7. |
| `TLS_NAME` | Expected certificate DNS name when different from the host or using an IP address. |
| `CA`, `CA_SHA256` | Optional private CA file path and independently verified SHA-256 digest, supplied together. |

## Running the tests

Use Node.js 22.18.0 or newer.

```sh
npm run check            # TypeScript type check
npm test                 # unit tests, no database
npm run test:db          # driver suite on disposable MySQL 8.4, MariaDB 11.8 and PostgreSQL 16 containers (Docker)
npm run test:db:versions # the same suite on each pinned older MySQL/MariaDB pair
npm run test:mysql-proxy # TLS ProxySQL refusal and direct reporting checks on disposable local fixtures
VSCODE_BIN=/path/to/code npm run test:vscode  # packaged VSIX in a real VS Code host (see test/vscode/README.md)
npm run test:release     # requires VSCODE_BIN and PgBouncer on PATH or PGBOUNCER_BIN
```

`test/integration/run.sh` starts a uniquely named Compose project with generated TLS files and per-run credentials,
binds only to `127.0.0.1`, and removes everything afterwards. To run against fixtures you keep running, start them with
`test/integration/start.sh` and pass the printed environment file to `run.sh`. To try another server image, set
`DBCLIENT_TEST_MYSQL_IMAGE` or `DBCLIENT_TEST_MARIADB_IMAGE` for `run.sh`.
