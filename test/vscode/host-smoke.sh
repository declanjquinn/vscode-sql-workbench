#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${VSCODE_BIN:?Set VSCODE_BIN to the Linux VS Code executable}"
package=${1:?Provide the VSIX to test}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/workspace" "$scratch/home"
unzip -q "$package" 'extension/*' -d "$scratch"
unset ELECTRON_RUN_AS_NODE VSCODE_IPC_HOOK_CLI VSCODE_ESM_ENTRYPOINT
export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/.config" XDG_CACHE_HOME="$scratch/home/.cache" XDG_DATA_HOME="$scratch/home/.local/share"
xvfb-run -a "$VSCODE_BIN" --no-sandbox --disable-gpu --disable-updates --disable-telemetry \
  --disable-extensions --disable-workspace-trust --user-data-dir="$scratch/user" \
  --extensions-dir="$scratch/extensions" --extensionDevelopmentPath="$scratch/extension" \
  --extensionTestsPath="$PWD/test/vscode/host-smoke.cjs" "$scratch/workspace"
