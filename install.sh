#!/usr/bin/env bash
# Package and install Code Workspace into local Cursor
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v npx >/dev/null 2>&1; then
  echo "Need Node.js / npx to package the extension" >&2
  exit 1
fi

npx --yes @vscode/vsce package --allow-missing-repository --skip-license --baseContentUrl none --baseImagesUrl none

VERSION="$(node -p "require('./package.json').version")"
VSIX="req-slice-${VERSION}.vsix"
if [[ ! -f "$VSIX" ]]; then
  echo "Expected ${VSIX} was not produced" >&2
  exit 1
fi

if command -v cursor >/dev/null 2>&1; then
  cursor --install-extension "$VSIX"
  echo "Installed ${VSIX}"
  echo "In Cursor run Developer: Reload Window, then look for Code Workspace in the Activity Bar."
else
  echo "Wrote ${VSIX}, but cursor CLI was not found."
  echo "In Cursor: Extensions → Install from VSIX, then pick that file."
fi
