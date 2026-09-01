const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("Recent tab has search by Name/Desc and no section title", () => {
  assert.match(panelSrc, /id="sliceQuery"/);
  assert.match(panelSrc, /Search Name or Desc/);
  assert.match(panelSrc, /function filterSlices\(/);
  assert.doesNotMatch(
    panelSrc,
    /existingPane[\s\S]*?<h2>Existing Workspaces<\/h2>/
  );
});

test("filterSlices matches slug or description case-insensitively", () => {
  // eslint-disable-next-line no-new-func
  const filterSlices = new Function(
    `${panelSrc.match(/function filterSlices\([\s\S]*?\n\}/)[0]}; return filterSlices;`
  )();
  const slices = [
    { slug: "kafka-canary-v1", description: "canary rollout" },
    { slug: "b2b-uniapp-v1", description: "小程序联调" },
  ];
  assert.equal(filterSlices(slices, "").length, 2);
  assert.equal(filterSlices(slices, "KAFKA").length, 1);
  assert.equal(filterSlices(slices, "小程序").length, 1);
  assert.equal(filterSlices(slices, "nope").length, 0);
});
