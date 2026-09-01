const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const cssSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");

test("Settings gear beside tabs opens Workspaces folder popover (scheme D)", () => {
  assert.match(panelSrc, /tabs-bar/);
  assert.match(panelSrc, /id="toggleSettings"/);
  assert.match(panelSrc, /settings-popover/);
  assert.match(panelSrc, /settingsOpen/);
  assert.doesNotMatch(panelSrc, /class="footer"/);
  assert.match(cssSrc, /\.tabs-bar/);
  assert.match(cssSrc, /\.settings-popover/);
  assert.match(cssSrc, /button\.gear/);
});
