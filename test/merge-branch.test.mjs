import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeMountedBranch } from "../packages/runtime/src/git/merge-branch.ts";
import { buildServer } from "./helpers/server.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-branch-merge-"));
  const repo = path.join(parent, "repo");
  const remote = path.join(parent, "origin.git");
  fs.mkdirSync(repo);
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-b", "production");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "测试作者");
  fs.writeFileSync(path.join(repo, "README"), "base\n");
  git("add", "README");
  git("commit", "-m", "基线");
  execFileSync("git", ["clone", "--bare", repo, remote], { stdio: "pipe" });
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "production");
  git("branch", "staging");
  git("branch", "test");
  git("push", "origin", "staging", "test");
  git("checkout", "-b", "feature");
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { repo, remote, git };
}

function remoteRev(remote, ref) {
  return execFileSync("git", ["--git-dir", remote, "rev-parse", ref], { encoding: "utf8" }).trim();
}

function remoteShow(remote, spec) {
  return execFileSync("git", ["--git-dir", remote, "show", spec], { encoding: "utf8" });
}

test("merges the committed branch tip and leaves the checkout, dirty files and local target", async (t) => {
  const f = fixture(t);
  const localStaging = f.git("rev-parse", "refs/heads/staging");
  fs.writeFileSync(path.join(f.repo, "feature.txt"), "committed\n");
  f.git("add", "feature.txt");
  f.git("commit", "-m", "功能");
  const feature = f.git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.repo, "feature.txt"), "dirty\n");
  fs.writeFileSync(path.join(f.repo, "dirty.txt"), "wip\n");
  f.git("push", "origin", "feature");
  const result = await mergeMountedBranch(f.repo, "feature", "staging");
  assert.equal(result.status, "merged");
  assert.equal(result.commit, feature);
  assert.equal(f.git("rev-parse", "HEAD"), feature);
  assert.equal(f.git("branch", "--show-current"), "feature");
  assert.equal(f.git("rev-parse", "refs/heads/staging"), localStaging);
  assert.equal(fs.readFileSync(path.join(f.repo, "feature.txt"), "utf8"), "dirty\n");
  assert.equal(remoteRev(f.remote, "staging"), feature);
  assert.equal(remoteShow(f.remote, "staging:feature.txt"), "committed\n");
  assert.equal(f.git("worktree", "list").includes(path.join(os.tmpdir(), "cwm-merge-")), false);
});

test("creates a merge commit when the target has unrelated file changes", async (t) => {
  const f = fixture(t);
  f.git("checkout", "staging");
  fs.writeFileSync(path.join(f.repo, "only-staging.txt"), "staging\n");
  f.git("add", "only-staging.txt");
  f.git("commit", "-m", "staging 侧");
  f.git("push", "origin", "staging");
  f.git("checkout", "feature");
  fs.writeFileSync(path.join(f.repo, "only-feature.txt"), "feature\n");
  f.git("add", "only-feature.txt");
  f.git("commit", "-m", "feature 侧");
  const feature = f.git("rev-parse", "HEAD");
  f.git("push", "origin", "feature");
  const result = await mergeMountedBranch(f.repo, "feature", "staging");
  assert.equal(result.status, "merged");
  assert.notEqual(result.commit, feature);
  assert.equal(f.git("rev-parse", "HEAD"), feature);
  assert.equal(f.git("branch", "--show-current"), "feature");
  assert.equal(remoteRev(f.remote, "staging"), result.commit);
  assert.equal(remoteShow(f.remote, "staging:only-feature.txt"), "feature\n");
  assert.equal(remoteShow(f.remote, "staging:only-staging.txt"), "staging\n");
  assert.equal(f.git("worktree", "list").includes(path.join(os.tmpdir(), "cwm-merge-")), false);
});

test("reports conflicts and does not push", async (t) => {
  const f = fixture(t);
  f.git("checkout", "staging");
  fs.writeFileSync(path.join(f.repo, "same.txt"), "staging\n");
  f.git("add", "same.txt");
  f.git("commit", "-m", "staging 改同一文件");
  f.git("push", "origin", "staging");
  const staging = remoteRev(f.remote, "staging");
  f.git("checkout", "feature");
  fs.writeFileSync(path.join(f.repo, "same.txt"), "feature\n");
  f.git("add", "same.txt");
  f.git("commit", "-m", "feature 改同一文件");
  const head = f.git("rev-parse", "HEAD");
  f.git("push", "origin", "feature");
  const result = await mergeMountedBranch(f.repo, "feature", "staging");
  assert.equal(result.status, "conflict");
  assert.deepEqual(result.files, ["same.txt"]);
  assert.equal(remoteRev(f.remote, "staging"), staging);
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("branch", "--show-current"), "feature");
  assert.equal(f.git("worktree", "list").includes(path.join(os.tmpdir(), "cwm-merge-")), false);
});

test("skips the push when the target already contains the branch", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, "feature.txt"), "done\n");
  f.git("add", "feature.txt");
  f.git("commit", "-m", "已经在 staging");
  f.git("push", "origin", "feature");
  f.git("push", "origin", "HEAD:staging");
  const staging = remoteRev(f.remote, "staging");
  const result = await mergeMountedBranch(f.repo, "feature", "staging");
  assert.equal(result.status, "contained");
  assert.equal(remoteRev(f.remote, "staging"), staging);
  assert.equal(f.git("branch", "--show-current"), "feature");
});

test("refuses a personal branch that is missing on the remote or has unpushed commits", async (t) => {
  const f = fixture(t);
  const staging = remoteRev(f.remote, "staging");
  fs.writeFileSync(path.join(f.repo, "feature.txt"), "local only\n");
  f.git("add", "feature.txt");
  f.git("commit", "-m", "还没推送");
  await assert.rejects(mergeMountedBranch(f.repo, "feature", "staging"), /尚未推送到远程仓库/);
  f.git("push", "origin", "feature");
  const pushed = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-m", "又一次未推送");
  await assert.rejects(mergeMountedBranch(f.repo, "feature", "staging"), /未推送的提交/);
  assert.equal(remoteRev(f.remote, "staging"), staging);
  assert.equal(remoteRev(f.remote, "feature"), pushed);
  assert.equal(f.git("branch", "--show-current"), "feature");
});

test("rejects a missing branch, a missing remote target and a target other than test or staging", async (t) => {
  const f = fixture(t);
  f.git("push", "origin", "feature");
  f.git("push", "origin", ":test");
  await assert.rejects(mergeMountedBranch(f.repo, "missing", "staging"), /尚未推送到远程仓库/);
  await assert.rejects(mergeMountedBranch(f.repo, "feature", "test"), /无法同步远端 test/);
  await assert.rejects(
    mergeMountedBranch(f.repo, "feature", "production"),
    /只能合入 test 或 staging/,
  );
  await assert.rejects(mergeMountedBranch(f.repo, "staging", "staging"), /源分支与目标分支相同/);
  assert.equal(f.git("branch", "--show-current"), "feature");
});

test("the center refuses to merge and leaves that to the assistant", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-merge-api-"));
  const app = await buildServer({ parent, projectRoot: process.cwd(), auth: false, watch: false });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/workspaces/ws/repositories/0/merge",
      payload: { target: "staging", branch: "feature" },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().code, "ASSISTANT_REQUIRED");
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
