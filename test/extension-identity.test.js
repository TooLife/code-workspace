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
  assert.equal(pkg.publisher, "jasontangdev");
  assert.match(pkg.description, /VS Code \/ Cursor/);
  assert.match(pkg.description, /Checkout/);
  assert.doesNotMatch(JSON.stringify(pkg), /reqSlice/);
  assert.doesNotMatch(JSON.stringify(pkg), /req-slice/);
});

test("extension Details README defaults to Chinese", () => {
  const readme = fs.readFileSync(path.join(__dirname, "..", "README.md"), "utf8");
  const ignore = fs.readFileSync(path.join(__dirname, "..", ".vscodeignore"), "utf8");
  assert.match(readme, /当前版本/);
  assert.match(readme, /两种模式/);
  assert.match(readme, /\*\*Worktree\*\*/);
  assert.match(readme, /\*\*Checkout\*\*/);
  assert.match(readme, /\[English\]\(README\.en\.md\)/);
  assert.doesNotMatch(ignore, /^README\.md$/m);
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
