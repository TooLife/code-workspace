const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
const js = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("repo rows use flat design E (no card; checked wash; Branch field kept)", () => {
  assert.match(js, /class="repo\$\{checked \? " is-checked" : ""\}\$\{isCheckout \? " is-checkout" : ""\}"/);
  assert.match(js, /class="repo-head"/);
  assert.match(js, /from-lab">From:</);
  assert.match(js, /FROM_PLACEHOLDER/);
  assert.match(js, /BRANCH_PLACEHOLDER/);
  assert.doesNotMatch(js, /class="branch-seg"/);
  assert.doesNotMatch(js, /<span>Branch<\/span>/);
  assert.doesNotMatch(js, /<span>From<\/span>/);
  assert.match(js, /class="side"/);
  assert.match(js, /data-from-mode-toggle/);
  assert.match(js, /data-remove=/);
  assert.match(css, /\.side\s*\{/);
  assert.match(css, /button\.mode\.is-checkout/);
  assert.doesNotMatch(js, /class="path" title="\$\{esc\(repo\.path\)\}/);
  assert.match(css, /\.repo\.is-checked\s*\{/);
  assert.match(css, /\.list-scroll-repos\s+\.row-list\s*\{[^}]*gap:\s*0/s);
  assert.match(css, /\.repo\s*\{[^}]*border-bottom:\s*1px solid/s);
  assert.match(css, /\.repo-head \.alias\s*\{[^}]*flex:\s*1 1 auto/s);
  assert.match(css, /\.from-pick\s*\{[^}]*margin:\s*0 0 0 auto/s);
  assert.match(css, /\.repo\.is-checked \.branch-wrap input\[data-branch-alias\]/);
  assert.match(css, /\.slice\s*\{[^}]*border:\s*1px solid/s);
});
