import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scopeKey } from "../apps/assistant/src/state.ts";
import { assistantFixture } from "./helpers/full-assistant.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** A bare origin plus a clone, so the assistant can resolve origin/<branch> like it does live. */
function repository(t, root, name) {
  const origin = path.join(root, name + "-origin");
  const work = path.join(root, name);
  fs.mkdirSync(origin);
  git(origin, "init", "-b", "production", "--bare");
  git(root, "clone", origin, work);
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "test@localhost");
  git(work, "checkout", "-b", "production");
  fs.writeFileSync(path.join(work, "README.md"), "base\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "base");
  git(work, "push", "-u", "origin", "production");
  git(work, "checkout", "-b", "feature/entry", "origin/production");
  fs.writeFileSync(path.join(work, "entry.sql"), "alter table goods add column entry_flag int;\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "add entry flag");
  git(work, "push", "-u", "origin", "feature/entry");
  git(work, "checkout", "production");
  return work;
}

test("branch activity keeps only branches that moved past the comparison branch", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const work = repository(t, f.directory, "goods");
  const repositoryId = "repo-goods";
  f.store.state.repositories[scopeKey(f.keys.id, f.account.id, repositoryId)] = work;
  f.store.save();

  const result = await f.local("POST", "/versions/branch-activity", {
    branches: [
      { repositoryId, branch: "production", compareBranch: "production" },
      { repositoryId, branch: "feature/entry", compareBranch: "production" },
      // An unregistered repository cannot be checked; it must stay in the release.
      { repositoryId: "repo-unknown", branch: "production", compareBranch: "production" },
    ],
  });
  assert.equal(result.response.statusCode, 200, JSON.stringify(result.body));
  const active = new Set(result.body.active);
  assert.ok(
    !active.has(repositoryId + "\u0000production"),
    "the comparison branch carries no work",
  );
  assert.ok(active.has(repositoryId + "\u0000feature/entry"), "a branch with commits stays");
  assert.ok(
    active.has("repo-unknown\u0000production"),
    "an unresolvable mount is kept, not dropped",
  );
});

test("branch activity rejects a payload without a branch list", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const result = await f.local("POST", "/versions/branch-activity", { branches: "nope" });
  assert.equal(result.response.statusCode, 400, JSON.stringify(result.body));
});
