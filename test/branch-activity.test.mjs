import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { branchHasChanges } from "../packages/runtime/src/git/commits.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-branch-activity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin");
  const clone = path.join(root, "clone");
  fs.mkdirSync(origin);
  git(origin, "init", "-b", "production", "--bare");
  const seed = path.join(root, "seed");
  git(root, "clone", origin, seed);
  git(seed, "config", "user.name", "Test");
  git(seed, "config", "user.email", "test@localhost");
  git(seed, "checkout", "-b", "production");
  fs.writeFileSync(path.join(seed, "README.md"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "base");
  git(seed, "push", "-u", "origin", "production");
  git(root, "clone", origin, clone);
  return { root, origin, clone };
}

test("a branch that still sits on its comparison branch has no changes", async (t) => {
  const { clone } = await fixture(t);
  git(clone, "checkout", "-B", "production", "--track", "origin/production");
  assert.equal(await branchHasChanges(clone, "production", "production"), false);
});

test("a branch ahead of the comparison branch has changes", async (t) => {
  const { clone } = await fixture(t);
  git(clone, "checkout", "-b", "feature/entry", "origin/production");
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(clone, "entry.sql"), "alter table goods add column entry_flag int;\n");
  git(clone, "add", ".");
  git(clone, "commit", "-m", "add entry flag");
  git(clone, "push", "-u", "origin", "feature/entry");
  assert.equal(await branchHasChanges(clone, "feature/entry", "production"), true);
});

test("a missing repository or unresolvable branch counts as changed", async (t) => {
  const { root, clone } = await fixture(t);
  assert.equal(await branchHasChanges(path.join(root, "absent"), "x", "production"), true);
  assert.equal(await branchHasChanges(clone, "no-such-branch", "production"), true);
  assert.equal(await branchHasChanges(clone, "feature/x", "no-such-base"), true);
});

test("a branch already merged into the comparison branch has no changes", async (t) => {
  const { clone } = await fixture(t);
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@localhost");
  git(clone, "checkout", "-b", "feature/merged", "origin/production");
  fs.writeFileSync(path.join(clone, "merged.txt"), "merged\n");
  git(clone, "add", ".");
  git(clone, "commit", "-m", "merged work");
  git(clone, "push", "-u", "origin", "feature/merged");
  git(clone, "push", "origin", "feature/merged:production");
  assert.equal(await branchHasChanges(clone, "feature/merged", "production"), false);
});
