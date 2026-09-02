const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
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

function gitCommon(cwd) {
  const abs = run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (abs.status === 0 && String(abs.stdout || "").trim()) return String(abs.stdout).trim();
  return String(run("git", ["-C", cwd, "rev-parse", "--git-common-dir"]).stdout || "").trim();
}

function initSource(tmp) {
  const source = path.join(tmp, "source");
  fs.mkdirSync(source);
  git(source, ["init", "-b", "main"]);
  git(source, ["config", "user.email", "test@example.com"]);
  git(source, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(source, "README"), "v1\n");
  git(source, ["add", "README"]);
  git(source, ["commit", "-m", "init"]);
  git(source, ["checkout", "-b", "feature/x"]);
  fs.writeFileSync(path.join(source, "README"), "v2\n");
  git(source, ["add", "README"]);
  git(source, ["commit", "-m", "feature"]);
  git(source, ["checkout", "main"]);
  return source;
}

function launch(parent, name, spec) {
  return run(
    "bash",
    [script, "--name", name, "--parent", parent, "--no-open", "--repo", spec],
    { env: process.env }
  );
}

test("panel and host persist Worktree/Checkout like From", () => {
  assert.match(panelSrc, /data-from-mode-toggle/);
  assert.match(panelSrc, /from_mode: normalizeFromMode\(state\.modes\[alias\]\)/);
  assert.match(panelSrc, /function fillDefaultModes\(/);
  assert.match(extSrc, /function repoLaunchSpec\(/);
  assert.match(extSrc, /checkout:\$\{spec\}/);
  assert.match(extSrc, /spec \+= `@%\$\{repo\.from\}`/);
  assert.match(extSrc, /item\.from_mode/);
});

test("Worktree still fails when the branch is already checked out", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-from-mode-wt-"));
  const source = initSource(tmp);
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(parent);

  const first = launch(parent, "first", `${source}=apps@feature/x`);
  assert.equal(first.status, 0, first.stderr || first.stdout);

  const locked = launch(parent, "second", `${source}=apps@feature/x`);
  assert.notEqual(locked.status, 0, "expected worktree occupancy fail");
  const err = `${locked.stderr || ""}\n${locked.stdout || ""}`;
  assert.match(err, /已在其他 worktree 检出/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Checkout clone can use a branch that is already in another worktree", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-from-mode-ck-"));
  const source = initSource(tmp);
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(parent);

  const first = launch(parent, "first", `${source}=apps@feature/x`);
  assert.equal(first.status, 0, first.stderr || first.stdout);

  const second = launch(parent, "second", `checkout:${source}=apps@feature/x`);
  assert.equal(second.status, 0, second.stderr || second.stdout);

  const dest = path.join(parent, "cw-second", "apps");
  assert.equal(fs.existsSync(dest), true);
  const branch = run("git", ["-C", dest, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(branch.stdout.trim(), "feature/x");
  assert.notEqual(gitCommon(dest), gitCommon(source), "Checkout dest must not be a linked worktree");

  const ws = JSON.parse(fs.readFileSync(path.join(parent, "cw-second", "cw-second.code-workspace"), "utf8"));
  assert.equal(ws.folders[0].path, "apps");
  assert.deepEqual(ws.settings["codeWorkspace.repos"], [
    { alias: "apps", branch: "feature/x", from_branch: "origin/production", from_mode: "checkout" },
  ]);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Checkout with empty Branch uses From as the target", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-from-mode-from-"));
  const source = initSource(tmp);
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(parent);

  const launched = launch(parent, "t", `checkout:${source}=apps@%feature/x`);
  assert.equal(launched.status, 0, launched.stderr || launched.stdout);
  const dest = path.join(parent, "cw-t", "apps");
  const branch = run("git", ["-C", dest, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(branch.stdout.trim(), "feature/x");
  const ws = JSON.parse(fs.readFileSync(path.join(parent, "cw-t", "cw-t.code-workspace"), "utf8"));
  assert.equal(ws.settings["codeWorkspace.repos"][0].from_mode, "checkout");
  assert.equal(ws.settings["codeWorkspace.repos"][0].from_branch, "feature/x");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Checkout refuses to convert an existing linked worktree in place", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-from-mode-refuse-"));
  const source = initSource(tmp);
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(parent);

  const first = launch(parent, "t", `${source}=apps@feature/x`);
  assert.equal(first.status, 0, first.stderr || first.stdout);

  const again = launch(parent, "t", `checkout:${source}=apps@feature/x`);
  assert.notEqual(again.status, 0);
  const err = `${again.stderr || ""}\n${again.stdout || ""}`;
  assert.match(err, /linked worktree/);

  fs.rmSync(tmp, { recursive: true, force: true });
});
