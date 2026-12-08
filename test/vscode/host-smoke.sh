#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${VSCODE_BIN:?Set VSCODE_BIN to the Linux VS Code executable}"
package=${1:?Provide the VSIX to test}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/workspace"
unzip -q "$package" 'extension/*' -d "$scratch"
xvfb-run -a "$VSCODE_BIN" --no-sandbox --disable-gpu --disable-updates --disable-telemetry \
  --disable-extensions --disable-workspace-trust --user-data-dir="$scratch/user" \
  --extensions-dir="$scratch/extensions" --extensionDevelopmentPath="$scratch/extension" \
  --extensionTestsPath="$PWD/test/vscode/host-smoke.cjs" "$scratch/workspace"
