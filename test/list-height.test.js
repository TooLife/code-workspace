const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
const js = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("Repos list fills remaining height (layout D) for New and Editing", () => {
  assert.match(css, /--repo-list-min-visible:\s*2/);
  assert.doesNotMatch(css, /--repo-list-visible:/);
  assert.match(css, /\.list-scroll-repos\s*\{[^}]*flex:\s*1/s);
  assert.match(css, /\.list-scroll-repos\s*\{[^}]*min-height:\s*calc\(/s);
  assert.match(css, /\.pane-create\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.section-form\s*\{[^}]*flex:\s*0\s+0\s+auto/s);
  assert.match(css, /\.list-scroll-fill\s*\{[^}]*flex:\s*1/s);
  assert.match(js, /pane-create/);
  assert.match(js, /section-form/);
  assert.match(js, /list-scroll-repos/);
  assert.match(js, /list-scroll-fill/);
  assert.match(js, /section-fill/);
});
