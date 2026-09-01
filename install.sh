#!/usr/bin/env bash
# Package and install Code Workspace into local Cursor and/or VS Code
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

# Resolve a host CLI: prefer PATH, then common macOS app locations.
find_cli() {
  local name="$1"
  shift
  local candidate
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  for candidate in "$@"; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

CURSOR_CLI="$(find_cli cursor \
  "${HOME}/.local/bin/cursor" \
  /usr/local/bin/cursor \
  /opt/homebrew/bin/cursor \
  "/Applications/Cursor.app/Contents/Resources/app/bin/cursor" \
  || true)"

CODE_CLI="$(find_cli code \
  /usr/local/bin/code \
  /opt/homebrew/bin/code \
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
  || true)"

installed=0

install_one() {
  local label="$1"
  local cli="$2"
  if [[ -z "$cli" ]]; then
    return 0
  fi
  echo "Installing into ${label} (${cli})…"
  "$cli" --install-extension "$VSIX"
  echo "Installed ${VSIX} into ${label}."
  installed=$((installed + 1))
}

install_one "Cursor" "${CURSOR_CLI:-}"
install_one "VS Code" "${CODE_CLI:-}"

if [[ "$installed" -eq 0 ]]; then
  echo "Wrote ${VSIX}, but neither cursor nor code CLI was found." >&2
  echo "Install manually: Extensions → Install from VSIX… → ${VSIX}" >&2
  echo "Or add the Cursor / VS Code shell command to PATH, then re-run." >&2
  exit 1
fi

echo "Reload Window (Developer: Reload Window) in each app where you installed, then look for Code Workspace in the Activity Bar."
