#!/usr/bin/env node
// Runs after `npm install -g cwm-assistant`. Starts the daemon and registers the login item so the
// package is usable straight from the install command, with no `cwm-assistant setup` follow-up.
//
// An install hook must never fail the install: every path here ends with exit code 0 and a line of
// advice instead of an error.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quiet = (message) => process.stderr.write("cwm-assistant: " + message + "\n");

/** /tmp is a symlink to /private/tmp on macOS, so comparing raw paths would miss the prefix. */
function real(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/**
 * Only a real global install should start anything.
 *
 * `npm ci` in this repository, a `--workspace` install, and `npm pack` all run this script too, and
 * a hook that spawns a daemon there would be a surprise. npm also runs hooks as root under
 * `sudo npm i -g`; that HOME has no LaunchAgents domain, so it would only produce a broken service.
 */
export function shouldAutoStart(
  env = process.env,
  platform = process.platform,
  root = packageRoot,
) {
  if (platform !== "darwin" && platform !== "win32") return false;
  if (env.npm_config_global !== "true") return false;
  const prefix = env.npm_config_prefix;
  if (!prefix) return false;
  // The package must be installed under the global prefix, not merely have a global flag set.
  const relative = path.relative(real(prefix), real(root));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  if (process.getuid && process.getuid() === 0) return false;
  return true;
}

async function main() {
  if (!shouldAutoStart()) return;
  try {
    await import("node:sqlite");
  } catch {
    quiet("当前 Node.js 不支持 node:sqlite，请升级到 22.13 或更高版本后重新安装。");
    return;
  }
  const entry = path.join(packageRoot, "dist", "main.js");
  if (!fs.existsSync(entry)) {
    quiet("安装包缺少构建产物，请运行 cwm-assistant start 手动启动。");
    return;
  }
  const child = spawn(
    process.execPath,
    [entry, "install", "--prefix", process.env.npm_config_prefix],
    {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      // Inheriting the package directory would keep it busy for the next upgrade on Windows.
      cwd: os.tmpdir(),
    },
  );
  child.unref();
}

// Run only when executed, not when a test imports shouldAutoStart.
const self = fileURLToPath(import.meta.url);
const invoked = process.argv[1];
if (invoked && real(invoked) === real(self)) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
