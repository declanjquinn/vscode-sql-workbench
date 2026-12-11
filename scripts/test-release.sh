#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
rm -f -- dist/tested-vsix.sha256
: "${VSCODE_BIN:?Set VSCODE_BIN to the Linux VS Code executable for the packaged acceptance tests}"
[[ -x "$VSCODE_BIN" ]] || { echo "VS Code executable is unavailable" >&2; exit 1; }
export PGBOUNCER_BIN=${PGBOUNCER_BIN:-$(command -v pgbouncer || true)}
[[ -x "$PGBOUNCER_BIN" ]] || { echo "Install PgBouncer or set PGBOUNCER_BIN for the pool acceptance tests" >&2; exit 1; }

npm run check
npm test
npm run package
vsix=$(node -p 'const p = require("./package.json"); p.name + "-" + p.version + ".vsix"')
digest=$(sha256sum "$vsix")
# Check every shipped file before launching the packaged extension.
python3 -I scripts/rebuild-vsix.py --verify-release "$vsix"
DBCLIENT_TEST_USE_VSIX=1 DBCLIENT_TEST_PROXY=1 bash test/integration/start.sh -- node --test --test-concurrency=1 \
  src/drivers.test.ts test/integration/mysql-proxy.test.mjs test/integration/pgbouncer-acceptance.test.mjs test/vscode/production-ui.test.mjs
# Driver acceptance imports source. Catch changes to source or media during the run before recording the digest.
npm run build
python3 -I scripts/rebuild-vsix.py --verify-release "$vsix"
echo "$digest" | sha256sum --check --strict
record=$(mktemp dist/tested-vsix.sha256.XXXXXX)
trap 'rm -f -- "$record"' EXIT
echo "$digest" > "$record"
mv -- "$record" dist/tested-vsix.sha256
