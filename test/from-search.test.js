const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");

function loadFilterBranchNames() {
  const m = panelSrc.match(/function filterBranchNames\(names, query\) \{[\s\S]*?\n\}/);
  assert.ok(m, "filterBranchNames must exist in panel.js");
  return new Function(`${m[0]}; return filterBranchNames;`)();
}

test("From menu has sticky search (scheme P)", () => {
  assert.match(panelSrc, /function filterBranchNames\(/);
  assert.match(panelSrc, /id="fromQuery"/);
  assert.match(panelSrc, /placeholder="Search branches"/);
  assert.match(panelSrc, /class="from-find"/);
  assert.match(panelSrc, /class="from-opts"/);
  assert.match(panelSrc, /No branches match/);
  assert.match(panelSrc, /function bindFromMenu\(/);
  assert.match(panelSrc, /function focusFromQuery\(/);
  assert.match(css, /\.from-find\s*\{/);
  assert.match(css, /\.from-opts\s*\{/);
  assert.match(css, /\.from-menu\s*\{[^}]*flex-direction:\s*column/s);
});

test("From menu can Fetch remotes (scheme U)", () => {
  assert.match(panelSrc, /class="from-fetch"/);
  assert.match(panelSrc, /data-from-fetch=/);
  assert.match(panelSrc, /data-from-fetch-one/);
  assert.match(panelSrc, /Fetch remote origin\//);
  assert.match(panelSrc, /post\("fetchBranches"/);
  assert.match(panelSrc, /No origin remote\./);
  assert.match(css, /\.from-fetch\s*\{/);
  assert.match(css, /\.from-act\s*\{/);
});

test("Fetch errors map to a one-line hint", () => {
  const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");
  const m = extSrc.match(/function explainFetchError\([\s\S]*?\n\}/);
  assert.ok(m, "explainFetchError must exist");
  const explainFetchError = new Function(`${m[0]}; return explainFetchError;`)();
  const fatal =
    "fatal: 'origin' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.";
  assert.equal(explainFetchError(fatal), "No origin remote.");
  assert.equal(explainFetchError("No origin remote."), "No origin remote.");
  assert.equal(
    explainFetchError("fatal: Could not read from remote repository."),
    "Cannot access origin. Check remote URL and login."
  );
  assert.equal(explainFetchError("fatal: couldn't find remote ref hotfix/pay", "hotfix/pay"), "origin has no branch “hotfix/pay”.");
});

test("filterBranchNames is case-insensitive substring and keeps order", () => {
  const filterBranchNames = loadFilterBranchNames();
  const names = ["production", "main", "req/b2b-uniapp-v1/apps", "origin/production"];
  assert.deepEqual(filterBranchNames(names, ""), names);
  assert.deepEqual(filterBranchNames(names, "PROD"), ["production", "origin/production"]);
  assert.deepEqual(filterBranchNames(names, "uni"), ["req/b2b-uniapp-v1/apps"]);
  assert.deepEqual(filterBranchNames(names, "zzz"), []);
  assert.deepEqual(filterBranchNames(null, "x"), []);
});

test("branchNameOk and nameKnown gate typed Fetch", () => {
  const fn = new Function(
    `${panelSrc.match(/function nameKnown\([\s\S]*?\n\}\n\nfunction branchNameOk\([\s\S]*?\n\}/)[0]}; return { nameKnown, branchNameOk };`
  )();
  assert.equal(fn.branchNameOk("hotfix/pay"), true);
  assert.equal(fn.branchNameOk("production"), true);
  assert.equal(fn.branchNameOk("../x"), false);
  assert.equal(fn.branchNameOk(""), false);
  assert.equal(fn.nameKnown(["production"], ["dev"], "DEV"), true);
  assert.equal(fn.nameKnown(["production"], ["dev"], "hotfix/pay"), false);
});
