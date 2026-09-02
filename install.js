#!/usr/bin/env node
"use strict";

/**
 * Cross-platform package + install for Code Workspace Manager.
 * Used by install.sh / install.ps1; can also run: node ./install.js
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = __dirname;
const IS_WIN = process.platform === "win32";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: "inherit",
    shell: IS_WIN,
    env: process.env,
  });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) fail(`Command failed (${result.status}): ${command} ${args.join(" ")}`);
}

function existsFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function which(bin) {
  const result = IS_WIN
    ? spawnSync("where.exe", [bin], { encoding: "utf8", env: process.env })
    : spawnSync("/bin/sh", ["-c", `command -v "${bin}"`], { encoding: "utf8", env: process.env });
  if (result.status !== 0) return "";
  const line = String(result.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  return line || "";
}

function winCandidates(name) {
  const local = process.env.LOCALAPPDATA || "";
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const home = os.homedir();
  if (name === "cursor") {
    return [
      path.join(local, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(local, "Programs", "Cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(pf, "Cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(home, "AppData", "Local", "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"),
      path.join(home, ".local", "bin", "cursor.cmd"),
      path.join(home, ".local", "bin", "cursor"),
    ];
  }
  return [
    path.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
    path.join(pf, "Microsoft VS Code", "bin", "code.cmd"),
    path.join(pf86, "Microsoft VS Code", "bin", "code.cmd"),
    path.join(local, "Programs", "Microsoft VS Code Insiders", "bin", "code-insiders.cmd"),
    path.join(home, ".local", "bin", "code.cmd"),
    path.join(home, ".local", "bin", "code"),
  ];
}

function unixCandidates(name) {
  const home = os.homedir();
  if (name === "cursor") {
    return [
      path.join(home, ".local", "bin", "cursor"),
      "/usr/local/bin/cursor",
      "/opt/homebrew/bin/cursor",
      "/usr/bin/cursor",
      "/opt/cursor/bin/cursor",
      "/usr/share/cursor/bin/cursor",
      "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
    ];
  }
  return [
    "/usr/local/bin/code",
    "/opt/homebrew/bin/code",
    "/usr/bin/code",
    "/snap/bin/code",
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
    path.join(home, ".local", "bin", "code"),
  ];
}

function resolveCli(name) {
  const fromPath = which(name);
  if (fromPath) return fromPath;
  if (IS_WIN) {
    const fromPathCmd = which(`${name}.cmd`);
    if (fromPathCmd) return fromPathCmd;
  }
  const candidates = IS_WIN ? winCandidates(name) : unixCandidates(name);
  for (const candidate of candidates) {
    if (existsFile(candidate)) return candidate;
  }
  return "";
}

function removeStaleVsix(dir, name, keepFile) {
  const keep = path.basename(keepFile);
  const prefix = `${name}-`;
  let removed = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".vsix") || !entry.startsWith(prefix) || entry === keep) continue;
    fs.unlinkSync(path.join(dir, entry));
    removed += 1;
  }
  return removed;
}

function uninstallLegacy(cli) {
  if (!cli) return;
  for (const id of ["localcoder.req-slice", "localcoder.code-workspace-manager"]) {
    spawnSync(cli, ["--uninstall-extension", id], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "ignore",
      shell: IS_WIN,
      env: process.env,
    });
  }
}

function installInto(label, cli, vsix) {
  if (!cli) return false;
  console.log(`Installing into ${label} (${cli})…`);
  uninstallLegacy(cli);
  run(cli, ["--install-extension", vsix]);
  console.log(`Installed ${path.basename(vsix)} into ${label}.`);
  return true;
}

function main() {
  const npx = which("npx") || (IS_WIN ? which("npx.cmd") : "");
  if (!npx) fail("Need Node.js / npx to package the extension (https://nodejs.org/)");

  run(npx, [
    "--yes",
    "@vscode/vsce",
    "package",
    "--allow-missing-repository",
    "--skip-license",
    "--baseContentUrl",
    "none",
    "--baseImagesUrl",
    "none",
  ]);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const vsix = path.join(ROOT, `${pkg.name}-${pkg.version}.vsix`);
  if (!existsFile(vsix)) fail(`Expected ${path.basename(vsix)} was not produced`);
  const stale = removeStaleVsix(ROOT, pkg.name, vsix);
  if (stale) console.log(`Removed ${stale} older VSIX file(s).`);

  let installed = 0;
  if (installInto("Cursor", resolveCli("cursor"), vsix)) installed += 1;
  if (installInto("VS Code", resolveCli("code"), vsix)) installed += 1;

  if (installed === 0) {
    console.error(`Wrote ${path.basename(vsix)}, but neither cursor nor code CLI was found.`);
    console.error(`Install manually: Extensions → Install from VSIX… → ${path.basename(vsix)}`);
    console.error("Or add the Cursor / VS Code shell command to PATH, then re-run.");
    console.error(`Platform: ${process.platform} ${process.arch}`);
    process.exit(1);
  }

  console.log(
    "Reload Window (Developer: Reload Window) in each app where you installed, then look for Code Workspace Manager in the Activity Bar."
  );
}

if (require.main === module) {
  main();
}

module.exports = { resolveCli, winCandidates, unixCandidates, existsFile, removeStaleVsix };
