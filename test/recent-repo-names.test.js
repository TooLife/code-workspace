const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");
const cssSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");

function loadSliceReposLine() {
  const escMatch = panelSrc.match(/function esc\([\s\S]*?\n\}/);
  const lineMatch = panelSrc.match(/function sliceReposLine\([\s\S]*?\n\}/);
  assert.ok(escMatch && lineMatch, "sliceReposLine/esc not found");
  return new Function(`${escMatch[0]}\n${lineMatch[0]}; return sliceReposLine;`)();
}

test("listSlices reads folders[].name for Recent", () => {
  assert.match(extSrc, /function workspaceFolderNames\(/);
  assert.match(extSrc, /folder\.name/);
  assert.match(extSrc, /folderNames = workspaceFolderNames/);
  assert.match(extSrc, /folderNames,/);
});

test("Recent items render N repos · aliases (scheme B)", () => {
  assert.match(panelSrc, /function sliceReposLine\(/);
  assert.match(cssSrc, /\.slice-repos/);
  const sliceReposLine = loadSliceReposLine();
  const html = sliceReposLine({ folderCount: 2, folderNames: ["apps", "erp-open-platform-ms"] });
  assert.match(html, /2 repos · apps, erp-open-platform-ms/);
  assert.match(html, /class="path slice-repos"/);
  const empty = sliceReposLine({ folderCount: 0, folderNames: [] });
  assert.match(empty, />0 repos</);
});
