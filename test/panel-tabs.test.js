const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

test("Panel tabs show New/Editing and Recent", () => {
  assert.match(panelSrc, /data-tab="create"/);
  assert.match(panelSrc, /data-tab="existing"/);
  assert.match(panelSrc, /createTabLabel = editing \? "Editing" : "New"/);
  assert.match(panelSrc, /Recent\$\{existingCount/);
  assert.match(panelSrc, /Create Workspace/);
  assert.match(panelSrc, />Edit<\/button>/);
  assert.match(panelSrc, /panelTab/);
  assert.match(panelSrc, /class="tabs"/);
  assert.match(panelSrc, /tab === "create" \? createPane : existingPane/);
});

test("Hand-typed existing Name blocks Launch; update only via editing", () => {
  assert.match(panelSrc, /nameTaken/);
  assert.match(panelSrc, /Name already exists\. Use Recent → Edit\./);
  assert.match(panelSrc, /const isUpdate = editing/);
  assert.match(panelSrc, /!nameTaken/);
  assert.match(panelSrc, /update:\s*editing/);
  assert.match(extSrc, /already exists\. Use Recent → Edit/);
  assert.match(extSrc, /existed && !isUpdate/);
});
