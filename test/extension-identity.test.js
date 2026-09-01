const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const ext = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");
const install = fs.readFileSync(path.join(__dirname, "..", "install.sh"), "utf8");
const script = fs.readFileSync(path.join(__dirname, "..", "scripts", "code-workspace.sh"), "utf8");

test("extension identity is code-workspace-manager / codeWorkspace", () => {
  assert.equal(pkg.name, "code-workspace-manager");
  assert.equal(pkg.displayName, "Code Workspace Manager");
  assert.match(JSON.stringify(pkg.contributes), /codeWorkspace\.panel/);
  assert.match(JSON.stringify(pkg.contributes), /codeWorkspace\.parentFolder/);
  assert.doesNotMatch(JSON.stringify(pkg), /reqSlice/);
  assert.doesNotMatch(JSON.stringify(pkg), /req-slice/);
});

test("runtime uses codeWorkspace ids and writes new description key", () => {
  assert.match(ext, /VIEW_TYPE = "codeWorkspace\.panel"/);
  assert.match(ext, /getConfiguration\("codeWorkspace"\)/);
  assert.match(ext, /codeWorkspace\.addRepo/);
  assert.match(ext, /codeWorkspace\.description/);
  assert.match(script, /codeWorkspace\.description/);
  assert.doesNotMatch(script, /reqSlice\.description/);
  assert.match(install, /node \.\/install\.js/);
});
