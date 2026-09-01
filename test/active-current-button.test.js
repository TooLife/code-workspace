const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("Existing Workspaces use Current button when slice is active in this window", () => {
  assert.match(panelSrc, /s\.active/);
  assert.match(panelSrc, /class="ghost current"/);
  assert.match(panelSrc, />Current</);
  assert.match(extSrc, /function markActiveSlices\(/);
  assert.match(extSrc, /workspace\.workspaceFile/);
  assert.match(extSrc, /markActiveSlices\(listSlices\(parent\)\)/);
});
