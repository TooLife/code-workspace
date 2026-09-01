const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("Panel uses Create / Existing tabs (layout D)", () => {
  assert.match(panelSrc, /data-tab="create"/);
  assert.match(panelSrc, /data-tab="existing"/);
  assert.match(panelSrc, /panelTab/);
  assert.match(panelSrc, /class="tabs"/);
  assert.match(panelSrc, /tab === "create" \? createPane : existingPane/);
});
