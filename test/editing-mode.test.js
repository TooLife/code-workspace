const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("Create supports editing mode with Start new workspace under Update (scheme A)", () => {
  assert.match(panelSrc, /editingSlug/);
  assert.match(panelSrc, /id="startNewWorkspace"/);
  assert.match(panelSrc, /class="linkish start-new"/);
  assert.match(panelSrc, /← Start new workspace/);
  assert.match(panelSrc, /function clearCreateForm\(/);
  assert.doesNotMatch(panelSrc, /banner info/);
  assert.doesNotMatch(panelSrc, /state\.info\) banners/);
  assert.match(panelSrc, /name-readonly/);
  assert.match(panelSrc, /name-value/);
  assert.doesNotMatch(panelSrc, /Name is locked while editing/);
  assert.match(
    panelSrc,
    /id="launch"[\s\S]{0,280}id="startNewWorkspace"/,
    "Start new must sit under the Update/Launch button"
  );
  assert.doesNotMatch(panelSrc, /Name: letters, digits, _ and - only\. No spaces\./);
});

test("host onMessage still handles loadSlice (Recent Edit)", () => {
  assert.match(extSrc, /msg\.type === "loadSlice"/);
  assert.match(extSrc, /this\.loadSlice\(msg\.slug\)/);
  assert.match(panelSrc, /post\("loadSlice"/);
  assert.match(extSrc, /msg\.type === "listBranches"/);
  assert.match(extSrc, /msg\.type === "fetchBranches"/);
  assert.match(extSrc, /git fetch origin --prune|fetch", "origin", "--prune"/);
  assert.match(extSrc, /async fetchBranches\(/);
});
