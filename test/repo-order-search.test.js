const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

test("Create pane puts workspace form above Repositories (B+D)", () => {
  const formIdx = panelSrc.indexOf('id="slug"');
  const reposIdx = panelSrc.indexOf("<h2>Repositories</h2>");
  assert.ok(formIdx > 0 && reposIdx > formIdx, "form section should appear before Repositories in createPane template");
  assert.doesNotMatch(panelSrc, /New Code Workspace/);
  assert.doesNotMatch(panelSrc, /editing \? "Workspace" : "New Code Workspace"/);
});

test("Repositories support search by alias or branch", () => {
  assert.match(panelSrc, /function filterRepos\(/);
  assert.match(panelSrc, /id="repoQuery"/);
  assert.match(panelSrc, /Search alias or branch/);
  assert.match(panelSrc, /repoQuery/);

  // eslint-disable-next-line no-new-func
  const filterRepos = new Function(
    `${panelSrc.match(/function filterRepos\([\s\S]*?\n\}/)[0]}; return filterRepos;`
  )();
  const repos = [
    { alias: "ms-dayhandle", currentBranch: "tzj_prod_ticket", last_form_branch: "main" },
    { alias: "ms-price", currentBranch: "main", last_form_branch: "main" },
    { alias: "apps", currentBranch: "feature/uniapp", last_form_branch: "" },
  ];
  const branches = { "ms-dayhandle": "req/b2b-v1", "ms-price": "", apps: "" };
  assert.equal(filterRepos(repos, branches, "").length, 3);
  assert.equal(filterRepos(repos, branches, "dayhandle").length, 1);
  assert.equal(filterRepos(repos, branches, "req/b2b").length, 1);
  assert.equal(filterRepos(repos, branches, "uniapp").length, 1);
  assert.equal(filterRepos(repos, branches, "nope").length, 0);
});
