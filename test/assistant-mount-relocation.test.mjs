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

/** Mount once, then switch the working directory and mount again. */
async function switched(t) {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const original = Object.values(f.store.state.mounts)[0];
  const root = path.join(f.directory, "root-two");
  fs.mkdirSync(root);
  assert.equal(
    (await f.local("PATCH", "/settings", { parentFolder: root })).response.statusCode,
    200,
  );
  const intent = await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
    requestId: "op-2",
    browserId: f.browserId,
    deviceId: f.store.state.identity.id,
    bindingId: f.binding.bindingId,
  });
  assert.equal(
    (await f.local("POST", "/jobs", intent.body)).response.statusCode,
    200,
    JSON.stringify(intent.body),
  );
  await f.jobs.idle();
  const job = (await f.local("GET", "/jobs/op-2")).body;
  return { ...f, original, root: fs.realpathSync(root), job };
}

test("mounting after the working directory changes moves the copy into the new root", async (t) => {
  const f = await switched(t);
  assert.equal(f.job.state, "succeeded", f.job.error);
  const moved = Object.values(f.store.state.mounts)[0];
  assert.equal(moved.managedRoot, f.root);
  assert.equal(moved.directory, path.join(f.root, path.basename(f.original.directory)));
  assert.equal(fs.existsSync(f.original.directory), false, "the old copy is moved, not duplicated");
  assert.ok(fs.existsSync(moved.workspaceFile));
});

test("uncommitted work and the checked-out branch survive the move", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const before = Object.values(f.store.state.mounts)[0];
  fs.writeFileSync(path.join(before.directory, "demo", "note.txt"), "local work\n");
  const root = path.join(f.directory, "root-two");
  fs.mkdirSync(root);
  await f.local("PATCH", "/settings", { parentFolder: root });
  const intent = await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
    requestId: "op-2",
    browserId: f.browserId,
    deviceId: f.store.state.identity.id,
    bindingId: f.binding.bindingId,
  });
  await f.local("POST", "/jobs", intent.body);
  await f.jobs.idle();
  const job = (await f.local("GET", "/jobs/op-2")).body;
  assert.equal(job.state, "succeeded", job.error);
  const moved = Object.values(f.store.state.mounts)[0];
  const folder = path.join(moved.directory, "demo");
  assert.equal(fs.readFileSync(path.join(folder, "note.txt"), "utf8"), "local work\n");
  // A linked worktree keeps an absolute admin path; without a repair git would report the old one.
  assert.equal(git(folder, "branch", "--show-current"), "feature/test");
  assert.equal(git(folder, "status", "--porcelain"), "?? note.txt");
  assert.match(
    git(folder, "rev-parse", "--show-toplevel"),
    new RegExp(folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
});

test("a copy already inside the working directory is reused, not moved", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute("op-1")).state, "succeeded");
  const before = Object.values(f.store.state.mounts)[0];
  const intent = await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
    requestId: "op-2",
    browserId: f.browserId,
    deviceId: f.store.state.identity.id,
    bindingId: f.binding.bindingId,
  });
  await f.local("POST", "/jobs", intent.body);
  await f.jobs.idle();
  const job = (await f.local("GET", "/jobs/op-2")).body;
  assert.equal(job.state, "succeeded", job.error);
  assert.equal(Object.values(f.store.state.mounts)[0].directory, before.directory);
  assert.ok(fs.existsSync(before.directory));
});
