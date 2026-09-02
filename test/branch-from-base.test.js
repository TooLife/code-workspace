const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");

const script = path.join(__dirname, "..", "scripts", "code-workspace.sh");
const panelSrc = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
const extSrc = fs.readFileSync(path.join(__dirname, "..", "extension.js"), "utf8");

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}

function git(cwd, args) {
  const r = run("git", args, { cwd });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r;
}

test("panel puts From chip on the alias row", () => {
  assert.match(panelSrc, /class="repo-head"/);
  assert.match(panelSrc, /from-lab">From:</);
  assert.match(panelSrc, /data-from-toggle/);
  assert.doesNotMatch(panelSrc, /class="branch-seg"/);
  assert.doesNotMatch(panelSrc, /<span>From<\/span>/);
  assert.doesNotMatch(panelSrc, /from-lab">from</);
  assert.match(panelSrc, /from: \(state\.bases\[alias\] \|\| ""\)\.trim\(\)/);
  assert.match(extSrc, /function listRepoBranches\(/);
  assert.match(extSrc, /listBranches/);
  assert.match(extSrc, /spec \+= `%\$\{repo\.from\}`/);
});

test("new worktree is created from the per-repo from ref, not production", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-from-base-"));
  const source = path.join(tmp, "source");
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(source);
  fs.mkdirSync(parent);

  git(source, ["init", "-b", "production"]);
  git(source, ["config", "user.email", "test@example.com"]);
  git(source, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(source, "README"), "from-production\n");
  git(source, ["add", "README"]);
  git(source, ["commit", "-m", "prod"]);
  git(source, ["checkout", "-b", "main"]);
  fs.writeFileSync(path.join(source, "README"), "from-main\n");
  git(source, ["add", "README"]);
  git(source, ["commit", "-m", "main"]);
  git(source, ["checkout", "production"]);

  const launched = run(
    "bash",
    [
      script,
      "--name",
      "t",
      "--parent",
      parent,
      "--no-open",
      "--repo",
      `${source}=demo@feature/from-main%main`,
    ],
    { env: process.env }
  );
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);

  const dest = path.join(parent, "cw-t", "demo");
  const branch = run("git", ["-C", dest, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(branch.stdout.trim(), "feature/from-main");
  const body = fs.readFileSync(path.join(dest, "README"), "utf8");
  assert.equal(body, "from-main\n");

  const ws = JSON.parse(fs.readFileSync(path.join(parent, "cw-t", "cw-t.code-workspace"), "utf8"));
  assert.deepEqual(ws.settings["codeWorkspace.repos"], [
    { alias: "demo", branch: "feature/from-main", from_branch: "main", from_mode: "worktree" },
  ]);

  fs.rmSync(tmp, { recursive: true, force: true });
});
