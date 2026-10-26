import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { prepared } from "./helpers/prepared-workspace.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

test("a mounted copy locks the working directory instead of moving it", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  const before = f.store.state.root;
  const root = path.join(f.directory, "root-two");
  fs.mkdirSync(root);
  const switched = await f.local("PATCH", "/settings", { parentFolder: root });
  assert.equal(switched.response.statusCode, 409);
  assert.match(switched.body.error, /1 个本机副本/);
  assert.equal(f.store.state.root, before, "the working directory is left untouched");
  assert.equal(fs.existsSync(mount.directory), true, "the copy is not moved or removed");
  assert.equal(git(path.join(mount.directory, "demo"), "branch", "--show-current"), "feature/test");
  fs.writeFileSync(path.join(mount.directory, "demo", "note.txt"), "local work\n");
  assert.equal(
    git(path.join(mount.directory, "demo"), "status", "--porcelain"),
    "?? note.txt",
    "uncommitted work is untouched by the refusal",
  );
});

test("removing every copy unlocks the working directory", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const removal = await f.local("DELETE", `/workspaces/${f.id}`, {
    confirmation: "sample",
    discardChanges: true,
  });
  assert.equal(removal.response.statusCode, 200, JSON.stringify(removal.body));
  const root = path.join(f.directory, "root-two");
  fs.mkdirSync(root);
  assert.equal(
    (await f.local("PATCH", "/settings", { parentFolder: root })).response.statusCode,
    200,
  );
  assert.equal(f.store.state.root, fs.realpathSync(root));
});

test("a copy outside the working directory does not lock it", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  // Simulate a copy left behind by an earlier directory: recorded, but not under the root.
  const elsewhere = path.join(f.directory, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.renameSync(mount.directory, path.join(elsewhere, path.basename(mount.directory)));
  const root = path.join(f.directory, "root-two");
  fs.mkdirSync(root);
  assert.equal(
    (await f.local("PATCH", "/settings", { parentFolder: root })).response.statusCode,
    200,
  );
});

test("saving the same directory is allowed and reports the locked count", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const saved = await f.local("PATCH", "/settings", {
    parentFolder: f.store.state.root,
    git: f.store.state.git,
  });
  assert.equal(saved.response.statusCode, 200, JSON.stringify(saved.body));
  const capabilities = (await f.local("GET", "/capabilities")).body;
  assert.equal(capabilities.mountedWorkspaces, 1);
});
