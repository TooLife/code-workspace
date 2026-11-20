import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readRemoteBranchCommits } from "../packages/runtime/src/git/commits.ts";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-remote-commits-"));
  const repo = path.join(parent, "repo");
  const remote = path.join(parent, "origin.git");
  const cache = path.join(parent, "cache");
  fs.mkdirSync(repo);
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-b", "production");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "测试作者");
  git("commit", "--allow-empty", "-m", "基线");
  execFileSync("git", ["clone", "--bare", repo, remote], { stdio: "pipe" });
  git("remote", "add", "origin", remote);
  git("push", "origin", "production");
  git("checkout", "-b", "feature");
  git("commit", "--allow-empty", "-m", "已推送的功能");
  git("push", "origin", "feature");
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { repo, remote, cache, git };
}

test("reads the pushed personal branch from a bare cache without a checkout", async (t) => {
  const f = fixture(t);
  const pushed = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-m", "还没推送");
  const page = await readRemoteBranchCommits(f.cache, f.remote, "feature", "production", 0, true);
  assert.equal(page.unavailable, undefined);
  assert.equal(page.total, 1);
  assert.equal(page.commits[0].subject, "已推送的功能");
  assert.equal(page.commits[0].hash, pushed);
  assert.equal(page.branch, "feature");
  assert.equal(f.git("branch", "--show-current"), "feature");
  assert.equal(fs.existsSync(path.join(f.cache, "feature")), false);
});
