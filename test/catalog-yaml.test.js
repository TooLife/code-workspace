const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");

const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("repos.yaml writes last_form_branch and still reads legacy branch", () => {
  assert.match(extSrc, /last_form_branch: ""/);
  assert.match(extSrc, /last_form_branch: \$\{yamlQuote\(repo\.last_form_branch\)\}/);
  assert.match(extSrc, /last_form_branch:\\s\*\(\.\*\)/);
  assert.match(extSrc, /branchMatch && current && !current\.last_form_branch/);
  assert.doesNotMatch(extSrc, /lines\.push\(`    branch:/);
  assert.match(extSrc, /next\.last_form_branch = hit\.from/);
  assert.match(extSrc, /last_from_mode: ""/);
  assert.match(extSrc, /last_from_mode:\\s\*\(\.\*\)/);
  assert.match(extSrc, /last_from_mode: \$\{yamlQuote\("checkout"\)\}/);
  assert.match(extSrc, /next\.last_from_mode = hit\.from_mode === "checkout"/);
});
