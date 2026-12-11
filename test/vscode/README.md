# Real workbench UI gate

`production-ui.test.mjs` launches a disposable Linux VS Code profile under
`xvfb-run`, installs the freshly packaged VSIX into that isolated profile, and
seeds two passwordless MySQL/MariaDB fixture users in the isolated databases. The integration
launcher also provisions a per-run marker credential; the test refuses to write
unless that credential authenticates on both database endpoints.
The test opts into confirmed writes on the disposable MySQL fixture. It drives the visible workbench
over Electron CDP and checks the configured login, authenticated account and initial roles on production
confirmations. A second connection verifies that a DDL statement commits
earlier work only after approval and that a rejected 13-edit grid batch changes no rows.
It renames a saved production query with a
pending update, checks that the first Run reports transaction loss, and verifies
that the next Run sees the original value on a new session. After restarting
VS Code with staging active, it checks the session-loss warning, the new database
session ID, and the restored production target. An independent copy must acknowledge
the old session and choose a target before running.
The MySQL flow checks that redacted history shows matched and changed row counts without
disclosing the production UPDATE. It also checks a real partial write to a disposable MyISAM
table, verifies the private history warning, cancels a retry, and checks that an isolated
restart preserves the pending review. After Disconnect, the production grid must lose
its rows and Export action, and Refresh must be disabled.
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

The test uses loopback databases and a private scratch workspace. Restart assertions require
persistent local profile storage. If the OS temporary directory is on tmpfs, the harness puts
the disposable profile under the checkout's ignored `dist` directory and removes it at teardown.
Set `TMPDIR` to a local ext4, XFS or Btrfs directory if the checkout is also on an unsupported volume.
Logs and prompt artifacts stay in the temporary directory. The test never opens the user's editor profile.
