const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("openWorkspace uses vscode.openFolder for the current host, not Cursor CLI", () => {
  assert.match(extSrc, /async function openWorkspace\(/);
  assert.match(extSrc, /vscode\.openFolder/);
  assert.doesNotMatch(extSrc, /findCursorCli/);
  assert.doesNotMatch(
    extSrc,
    /openWorkspace[\s\S]*?cursor.*-n|spawnSync\(cli,\s*\["-n"/,
    "openWorkspace must not spawn cursor -n"
  );
});
