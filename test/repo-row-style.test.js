const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
const js = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("repo rows use flat design E (no card; checked wash; Branch field kept)", () => {
  assert.match(js, /class="repo\$\{checked \? " is-checked" : ""\}"/);
  assert.match(js, /class="field branch-field"/);
  assert.match(js, />Branch</);
  assert.match(js, /class="alias" title="\$\{esc\(repo\.path\)\}/);
  assert.doesNotMatch(js, /class="path" title="\$\{esc\(repo\.path\)\}/);
  assert.match(css, /\.repo\.is-checked\s*\{/);
  assert.match(css, /\.list-scroll-repos\s+\.row-list\s*\{[^}]*gap:\s*0/s);
  assert.match(css, /\.repo\s*\{[^}]*border-bottom:\s*1px solid/s);
  assert.match(css, /label\.field\.branch-field input\s*\{[^}]*border-color:\s*transparent/s);
  assert.match(css, /\.repo\.is-checked label\.field\.branch-field input/);
  assert.match(css, /\.slice\s*\{[^}]*border:\s*1px solid/s);
});
