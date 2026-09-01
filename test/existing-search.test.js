const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("Existing tab has search by Name/Desc and no section title", () => {
  assert.match(panelSrc, /id="sliceQuery"/);
  assert.match(panelSrc, /Search Name or Desc/);
  assert.match(panelSrc, /function filterSlices\(/);
  assert.doesNotMatch(
    panelSrc,
    /existingPane[\s\S]*?<h2>Existing Workspaces<\/h2>/
  );
});

test("filterSlices matches slug or description case-insensitively", () => {
  const start = panelSrc.indexOf("function filterSlices(");
  const end = panelSrc.indexOf("\nfunction render(", start);
  assert.ok(start >= 0 && end > start);
  const fnSrc = panelSrc.slice(start, end);
  const sandbox = {};
  vm.runInNewContext(`${fnSrc}\nthis.filterSlices = filterSlices;`, sandbox);
  const slices = [
    { slug: "b2b-uniapp-v1", description: "b2b小程序v1" },
    { slug: "kafka-canary-v1", description: "canary deploy" },
  ];
  assert.equal(sandbox.filterSlices(slices, "").length, 2);
  assert.equal(sandbox.filterSlices(slices, "B2B").map((s) => s.slug).join(","), "b2b-uniapp-v1");
  assert.equal(sandbox.filterSlices(slices, "小程序").map((s) => s.slug).join(","), "b2b-uniapp-v1");
  assert.equal(sandbox.filterSlices(slices, "canary").map((s) => s.slug).join(","), "kafka-canary-v1");
  assert.equal(sandbox.filterSlices(slices, "nope").length, 0);
});
