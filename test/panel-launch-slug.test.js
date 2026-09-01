const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

function launchClickBody() {
  const match = panelSrc.match(
    /getElementById\("launch"\)\.addEventListener\("click", \(\) => \{([\s\S]*?)^\s*\}\);/m
  );
  assert.ok(match, "Launch click handler should exist");
  return match[1];
}

test("Launch posts the live workspace name, not the slug captured at last render", () => {
  const body = launchClickBody();
  assert.doesNotMatch(
    body,
    /post\("launch", \{\s*slug,/,
    "post('launch') must not send the render-time `slug` binding; typing a name does not re-render"
  );
  assert.match(
    body,
    /slug:\s*(liveSlug|String\(state\.slug|state\.slug|slugInput\.value)/,
    "Launch must read the current input/state name"
  );
});

test("New Code Workspace form has Name and Desc fields", () => {
  assert.match(panelSrc, /<span>Name<\/span>/);
  assert.match(panelSrc, /id="desc"/);
  assert.match(panelSrc, /<span>Desc<\/span>/);
  assert.doesNotMatch(panelSrc, /Workspace name/);
});

test("Launch posts the live description", () => {
  const body = launchClickBody();
  assert.match(
    body,
    /desc:\s*(liveDesc|String\(state\.desc|state\.desc|descInput\.value)/,
    "Launch must send the current Desc value"
  );
});
