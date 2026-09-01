const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("os");

const root = path.join(__dirname, "..");
const installJs = fs.readFileSync(path.join(root, "install.js"), "utf8");
const installSh = fs.readFileSync(path.join(root, "install.sh"), "utf8");
const installPs1 = fs.readFileSync(path.join(root, "install.ps1"), "utf8");
const { winCandidates, unixCandidates } = require(path.join(root, "install.js"));

test("install wrappers delegate to install.js", () => {
  assert.match(installSh, /node \.\/install\.js/);
  assert.match(installPs1, /install\.js/);
  assert.match(installJs, /win32/);
  assert.match(installJs, /LOCALAPPDATA/);
  assert.match(installJs, /Applications\/Cursor\.app/);
  assert.match(installJs, /Microsoft VS Code/);
});

test("CLI candidate lists cover Windows and Unix layouts", () => {
  const winCursor = winCandidates("cursor");
  const winCode = winCandidates("code");
  const unixCursor = unixCandidates("cursor");
  const unixCode = unixCandidates("code");
  assert.ok(winCursor.some((p) => p.includes("cursor.cmd")));
  assert.ok(winCode.some((p) => p.includes("code.cmd")));
  assert.ok(unixCursor.some((p) => p.includes("Cursor.app") || p.includes(".local/bin/cursor")));
  assert.ok(unixCode.some((p) => p.includes("code")));
  assert.ok(unixCursor.every((p) => path.isAbsolute(p) || p.startsWith(os.homedir())));
});
