const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const cssSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");

test("Desc below shows selected repo tags with branch and unselect", () => {
  assert.doesNotMatch(panelSrc, /Selected \$\{selected\.size\}/);
  assert.match(panelSrc, /selected-tags/);
  assert.match(panelSrc, /data-unselect/);
  assert.match(panelSrc, /selectedTagsHtml/);
  assert.match(panelSrc, /class="branch" title=/);
  assert.match(panelSrc, /function tagBranchText\(/);
  assert.match(panelSrc, /normalizeFromMode\(state\.modes\[alias\]\) !== "checkout"/);
  assert.match(panelSrc, /syncSelectedTagBranch\(el, tagBranchText\(alias\)\)/);
  assert.match(panelSrc, /class="mode-chip/);
  assert.match(cssSrc, /\.selected-tag/);
  assert.match(cssSrc, /\.tag-x/);
  assert.match(cssSrc, /\.mode-chip/);
  assert.match(cssSrc, /\.selected-tag \.mode-chip\s*\{[^}]*margin-left:\s*auto/s);
  assert.match(cssSrc, /max-width:\s*38%/);
});
