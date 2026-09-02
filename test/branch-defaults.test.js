const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("New fills From from repos.yaml last_form_branch; Branch stays empty", () => {
  assert.match(panelSrc, /const BRANCH_PLACEHOLDER = "New branch"/);
  assert.match(panelSrc, /const FROM_PLACEHOLDER = "Select branch"/);
  assert.match(panelSrc, /repo\.last_form_branch/);
  assert.match(panelSrc, /state\.bases\[alias\] = String\(repo\.last_form_branch/);
  assert.match(panelSrc, /if \(state\.branches\[alias\] === undefined\) state\.branches\[alias\] = ""/);
  assert.match(panelSrc, /repo\.last_from_mode/);
  assert.match(panelSrc, /state\.modes\[alias\] = normalizeFromMode\(repo\.last_from_mode\)/);
  assert.doesNotMatch(panelSrc, /if \(!editing && selected\.size === 0\) state\.bases = \{\}/);
  assert.doesNotMatch(panelSrc, /let lastFrom/);
  assert.doesNotMatch(panelSrc, /remembered/);
});

test("Edit echoes .code-workspace folders and from_branch", () => {
  assert.match(extSrc, /function workspaceRepoRecords\(/);
  assert.match(extSrc, /settings\["codeWorkspace.repos"\]/);
  assert.match(extSrc, /item\.from_branch \|\| item\.from/);
  assert.match(extSrc, /rec\.branch \|\| workspaceRepoBranch\(reqDir, repo, resolved\)/);
  assert.match(extSrc, /bases\[repo\.alias\] = rec\.from_branch/);
  assert.match(extSrc, /modes\[repo\.alias\] = normalizeFromMode\(rec\.from_mode\)/);
  assert.doesNotMatch(extSrc, /bases\[repo\.alias\] = rec\.from \|\| "production"/);
  assert.doesNotMatch(extSrc, /bases\[repo\.alias\] = .*last_form_branch/);
  assert.doesNotMatch(extSrc, /modes\[repo\.alias\] = .*last_from_mode/);
  assert.match(extSrc, /function workspaceRepoBranch\(/);
  assert.doesNotMatch(
    extSrc,
    /currentBranch\(resolved\) \|\| currentBranch\(repo\.path\) \|\| repo\.branch/
  );
});

test("Edit From does not fall back to last_form_branch or production", () => {
  assert.doesNotMatch(panelSrc, /const DEFAULT_FROM = "production"/);
  assert.match(panelSrc, /function repoRowValues\(/);
  assert.match(panelSrc, /if \(editing && !checked\) return \{ branchVal: "", fromVal: "" \}/);
});
