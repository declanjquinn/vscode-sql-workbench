# Real workbench UI gate

`production-ui.test.mjs` launches a disposable Linux VS Code profile under
`xvfb-run`, installs the freshly packaged VSIX into that isolated profile, and
seeds two passwordless MySQL/MariaDB fixture users in the isolated databases. The integration
launcher also provisions a per-run marker credential; the test refuses to write
unless that credential authenticates on both database endpoints.
The test drives the visible workbench over Electron CDP and checks the login on
production confirmations. A second connection verifies that a DDL statement commits
earlier work only after approval and that a rejected 13-edit grid batch changes no rows.
It renames a saved production query with a
pending update, checks that the first Run reports transaction loss, and verifies
that the next Run sees the original value on a new session. After restarting
VS Code with staging active, it checks the session-loss warning, the new database
session ID, and the restored production target. An independent copy must acknowledge
the old session and choose a target before running.
The MySQL flow also checks a real partial write to a disposable MyISAM table.
It verifies the private history warning, cancels a retry, and checks that an
isolated restart preserves the pending review.
The test records the confirmation text and restored target in a temporary
`observed-prompts.json` artifact.

The same packaged test file also runs a PostgreSQL acceptance flow when the
integration launcher provides `DBCLIENT_TEST_POSTGRES_PORT`. It authenticates
the per-run marker first, then creates a fixture role with a generated password and a uniquely named table
in `shop`, and removes them during teardown. The PostgreSQL flow checks the
production target and schema in a cancelled `UPDATE` confirmation, verifies
that the row is unchanged, and restores a saved PostgreSQL query after an
isolated VS Code restart with a fresh backend and the original target. Missing
PostgreSQL prerequisites fail this acceptance gate just like the MySQL flow;
`npm run test:vscode` supplies them through `test/integration/run.sh`. It uses
the Add Connection flow to save the TLS PostgreSQL profile and its password in the disposable VS Code profile. The driver tests cover PostgreSQL grid edits. The release suite checks that a second PgBouncer client gets clean session state on the same backend in both session and transaction pooling.

Use Node.js 22.18.0 or newer and set `VSCODE_BIN` to a Linux VS Code executable. The command packages the extension, creates fresh database fixtures, and removes them after the test. An old `DBCLIENT_TEST_ENV_FILE` is intentionally rejected unless it contains the current run's marker credential.

```sh
VSCODE_BIN=/path/to/VSCode-linux-x64/code npm run test:vscode
```

The test uses only `127.0.0.1`, a scratch workspace, and per-run `/tmp`
profile/artifact directories. It never reads or writes the user's editor
profile.
