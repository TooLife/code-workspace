const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const script = path.join(__dirname, "..", "scripts", "code-workspace.sh");

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    ...opts,
  });
}

function git(cwd, args) {
  const r = run("git", args, { cwd });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r;
}

test("Launch fails when target branch is already checked out elsewhere (no req/ fallback)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-branch-locked-"));
  const source = path.join(tmp, "source");
  const parent = path.join(tmp, "parent");
  fs.mkdirSync(source);
  fs.mkdirSync(parent);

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

  // source is already on feature/x — second worktree for the same branch must fail
  const head = run("git", ["-C", source, "rev-parse", "--abbrev-ref", "HEAD"]);
  assert.equal(head.stdout.trim(), "feature/x");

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
      `${source}=demo@feature/x`,
    ],
    { env: process.env }
  );

  assert.notEqual(launched.status, 0, "expected non-zero exit when branch is locked");
  const err = `${launched.stderr || ""}\n${launched.stdout || ""}`;
  assert.match(err, /已在其他 worktree 检出/);
  assert.match(err, /feature\/x/);
  assert.ok(err.includes(source), `stderr should name occupying path ${source}, got:\n${err}`);

  const isolated = run("git", ["-C", source, "show-ref", "--verify", "--quiet", "refs/heads/req/t/demo"]);
  assert.notEqual(isolated.status, 0, "must not create req/t/demo fallback branch");

  const dest = path.join(parent, "cw-t", "demo");
  assert.equal(fs.existsSync(dest), false, "must not leave a worktree dest after hard fail");

  fs.rmSync(tmp, { recursive: true, force: true });
});
