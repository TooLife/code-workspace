const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const cssSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("Existing Workspaces use Current button when slice is active in this window", () => {
  assert.match(panelSrc, /s\.active/);
  assert.match(panelSrc, /class="ghost current"/);
  assert.match(panelSrc, />Current</);
  assert.match(extSrc, /function markActiveSlices\(/);
  assert.match(extSrc, /workspace\.workspaceFile/);
  assert.match(extSrc, /markActiveSlices\(listSlices\(parent\)\)/);
});

test("Recent Edit becomes orange Editing for the workspace being edited", () => {
  assert.match(panelSrc, /class="ghost editing"/);
  assert.match(panelSrc, />Editing</);
  assert.match(panelSrc, /s\.slug === editingSlug/);
  assert.match(cssSrc, /\.ghost\.editing/);
  assert.match(cssSrc, /charts-orange|#d29922/);
  assert.match(cssSrc, /color-mix\(in srgb/);
});

test("ghost and gear buttons use borderless hover wash (style B)", () => {
  assert.match(cssSrc, /button\.ghost\s*\{[^}]*border-color:\s*transparent/s);
  assert.match(cssSrc, /button\.ghost:hover:not\(:disabled\)/);
  assert.match(cssSrc, /button\.gear\s*\{[^}]*border:\s*1px solid transparent/s);
  assert.match(cssSrc, /toolbar-hoverBackground|list-hoverBackground/);
});
