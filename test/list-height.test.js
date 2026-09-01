const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
const js = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("List heights follow layout D: repos ~5 rows, existing flex-fill", () => {
  assert.match(css, /--repo-list-visible:\s*5/);
  assert.match(css, /\.list-scroll-repos\s*\{[^}]*max-height:\s*calc\(/s);
  assert.match(css, /\.list-scroll-fill\s*\{[^}]*flex:\s*1/s);
  assert.doesNotMatch(css, /max-height:\s*min\(38vh,\s*340px\)/);
  assert.doesNotMatch(css, /max-height:\s*min\(22vh,\s*200px\)/);
  assert.match(js, /list-scroll-repos/);
  assert.match(js, /list-scroll-fill/);
  assert.match(js, /section-fill/);
  assert.match(js, /pane-fill/);
});
