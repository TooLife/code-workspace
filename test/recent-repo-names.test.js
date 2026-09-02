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

test("Recent list is newest .code-workspace first", () => {
  assert.match(extSrc, /function compareSlicesByRecent\(/);
  assert.match(extSrc, /mtimeMs: fs\.statSync\(workspace\)\.mtimeMs/);
  assert.match(extSrc, /slices\.sort\(compareSlicesByRecent\)/);
  assert.doesNotMatch(extSrc, /slices\.sort\(\(a, b\) => a\.slug\.localeCompare/);
  const compareSlicesByRecent = new Function(
    `${extSrc.match(/function compareSlicesByRecent\([\s\S]*?\n\}/)[0]}; return compareSlicesByRecent;`
  )();
  const ordered = [
    { slug: "older", mtimeMs: 100 },
    { slug: "newer", mtimeMs: 300 },
    { slug: "mid", mtimeMs: 200 },
    { slug: "tie-b", mtimeMs: 200 },
    { slug: "tie-a", mtimeMs: 200 },
  ].sort(compareSlicesByRecent);
  assert.deepEqual(
    ordered.map((s) => s.slug),
    ["newer", "mid", "tie-a", "tie-b", "older"]
  );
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
