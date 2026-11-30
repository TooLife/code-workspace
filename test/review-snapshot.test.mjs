import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditLocalVersion } from "../packages/runtime/src/reviews/audit.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function commit(cwd, file, text, message) {
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", message);
}

function input(local, remote) {
  return {
    version: { id: "ver", name: "V1", archived_at: null },
    requirements: [{ id: "req", key: "R1" }],
    mounts: [
      {
        repository_id: "repo-1",
        requirement_id: "req",
        alias: "demo",
        branch: "feature",
        canonical_path: local,
        remote_url: remote,
        review_enabled: 1,
        compare_branch: "production",
      },
    ],
  };
}

test("review snapshot reuses the local clone and still reads the latest remote tip", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-review-snap-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const bare = path.join(parent, "origin.git");
  const seed = path.join(parent, "seed");
  git(parent, "init", "--bare", "-b", "production", bare);
  git(parent, "clone", bare, seed);
  commit(seed, "README.md", "base\n", "base");
  git(seed, "branch", "staging");
  git(seed, "checkout", "-b", "feature");
  commit(seed, "feature.txt", "feature\n", "feature");
  git(seed, "push", "origin", "production", "staging", "feature");
  const local = path.join(parent, "local");
  git(parent, "clone", "--single-branch", "--branch", "feature", bare, local);
  const stale = git(bare, "rev-parse", "refs/heads/production");
  git(seed, "checkout", "production");
  commit(seed, "README.md", "remote\n", "remote tip");
  git(seed, "push", "origin", "production");
  const latest = git(bare, "rev-parse", "refs/heads/production");
  assert.notEqual(latest, stale);
  assert.throws(() => git(local, "rev-parse", "--verify", "refs/remotes/origin/production"));

  const run = path.join(parent, "reviews", "run-1");
  const started = Date.now();
  const report = await auditLocalVersion(input(local, bare), run, "run-1", "hash", {}, () => {});
  const elapsed = Date.now() - started;
  const result = report.snapshot.results[0];
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.refs.production, latest);
  const directory = path.join(run, "repo-1");
  assert.equal(git(directory, "rev-parse", "--is-shallow-repository"), "false");
  assert.match(git(directory, "config", "--get", "remote.origin.url"), /sources/);
  assert.throws(() => git(local, "rev-parse", "--verify", "refs/remotes/origin/production"));
  assert.ok(elapsed < 30_000, "snapshot took " + elapsed + "ms");

  commit(seed, "README.md", "newer\n", "newer tip");
  git(seed, "push", "origin", "production");
  const newer = git(bare, "rev-parse", "refs/heads/production");
  const again = await auditLocalVersion(
    input(local, bare),
    path.join(parent, "reviews", "run-2"),
    "run-2",
    "hash",
    {},
    () => {},
  );
  assert.equal(again.snapshot.results[0].refs.production, newer);

  const remoteOnly = input("", bare);
  remoteOnly.mounts[0].repository_id = "repo-remote";
  remoteOnly.mounts[0].canonical_path = "";
  const remoteRun = path.join(parent, "reviews", "run-3");
  const fromRemote = await auditLocalVersion(remoteOnly, remoteRun, "run-3", "hash", {}, () => {});
  assert.equal(
    fromRemote.snapshot.results[0].error,
    undefined,
    fromRemote.snapshot.results[0].error,
  );
  assert.equal(fromRemote.snapshot.results[0].refs.production, newer);
  assert.equal(
    git(path.join(remoteRun, "repo-remote"), "rev-parse", "--is-shallow-repository"),
    "false",
  );
});
