#!/usr/bin/env bash
# Package and install Code Workspace Manager (macOS / Linux / Windows Git Bash or WSL).
# Delegates to install.js so CLI discovery stays cross-platform.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Need Node.js to run the installer (https://nodejs.org/)" >&2
  exit 1
fi

exec node ./install.js "$@"
