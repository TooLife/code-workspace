import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assistantFixture } from "./helpers/full-assistant.mjs";
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

import { prepared } from "./helpers/prepared-workspace.mjs";

test("assistant edits branches and converts mount modes while retaining user files and stable identity", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const file = path.join(f.store.state.root, "cw-sample", "cw-sample.code-workspace");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.settings.custom = "preserve";
  fs.writeFileSync(file, JSON.stringify(doc));
  const edited = await f.central(
    "PUT",
    `/workspaces/${f.id}/repositories`,
    {
      ...f.payload,
      description: "updated",
      repositories: [
        { repositoryId: f.repo.id, branch: "main", mode: "checkout", fromRef: "main" },
      ],
    },
    { "Idempotency-Key": "edit-1" },
  );
  assert.equal(edited.response.status, 200, JSON.stringify(edited.body));
  const result = await f.execute("edit-operation");
  assert.equal(result.state, "succeeded", JSON.stringify(result));
  const updated = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(updated.settings.custom, "preserve");
  assert.equal(updated.settings["codeWorkspace.description"], "updated");
  assert.equal(updated.settings["codeWorkspace.repos"][0].from_mode, "checkout");
  assert.equal(
    git(path.resolve(path.dirname(file), updated.folders[0].path), "branch", "--show-current"),
    "main",
  );
  assert.ok(
    fs.existsSync(path.join(path.dirname(file), "demo", "file.txt")),
    "old worktree retained",
  );
  assert.equal(result.result.workspaceId, f.id);
});

test("unwritable or missing local root never creates a server copy; retry reuses center definition", async (t) => {
  const f = await prepared(t);
  const root = f.store.state.root;
  fs.rmdirSync(root);
  const failed = await f.execute();
  assert.equal(failed.state, "failed");
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
  fs.mkdirSync(root);
  const retried = await f.execute();
  assert.equal(retried.state, "succeeded", JSON.stringify(retried));
  assert.equal((await f.central("GET", "/workspaces")).body.length, 1);
});

test("existing unrelated destination is preserved and jobs remain retryable", async (t) => {
  const f = await prepared(t);
  const directory = path.join(f.store.state.root, "cw-sample");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "user.txt"), "do not overwrite");
  const result = await f.execute();
  assert.equal(result.state, "failed");
  assert.equal(fs.readFileSync(path.join(directory, "user.txt"), "utf8"), "do not overwrite");
  assert.equal(git(f.source, "branch", "--list", "feature/test"), "");
});

test("local settings change cannot switch, reset or migrate center database", async (t) => {
  const f = await prepared(t);
  const database = f.center.workbench.contexts.current().db;
  const nextRoot = path.join(f.directory, "another-local");
  fs.mkdirSync(nextRoot);
  const saved = await f.local("PATCH", "/settings", {
    parentFolder: nextRoot,
    tools: { cursor: "cursor" },
  });
  assert.equal(saved.response.statusCode, 200);
  assert.equal(f.center.workbench.contexts.current().db, database);
  assert.equal((await f.central("GET", `/workspaces/${f.id}/definition`)).body.id, f.id);
  const rejected = await f.central("PATCH", "/settings", { parentFolder: nextRoot });
  assert.equal(rejected.response.status, 409);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM workspaces").get().n, 1);
});

test("a clone cache under <root>/.cwm is not reported as a registered repository", async (t) => {
  const f = await assistantFixture(t);
  await f.pair();
  const repo = (await f.central("POST", "/repositories", { alias: "cached", remoteUrl: "" })).body;
  // Exactly the layout a job-created clone uses: a real repository under the cache directory.
  const cache = path.join(f.store.state.root, ".cwm", "wb", "user", repo.id);
  fs.mkdirSync(cache, { recursive: true });
  git(cache, "init", "-b", "main");
  const registered = await f.local("POST", "/repositories", { repositoryId: repo.id, path: cache });
  assert.equal(registered.response.statusCode, 200, JSON.stringify(registered.body));

  const listed = (await f.local("GET", "/repositories")).body;
  assert.deepEqual(listed, [], "the page must not show the assistant's own cache as a source");
});
