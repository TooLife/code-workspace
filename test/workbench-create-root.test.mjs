import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { prepared } from "./helpers/prepared-workspace.mjs";

// CP-02: shared registration is now independent of the browser computer's root.
// The assistant must still reject unusable roots without writing to the center.
test("creation rejects unusable assistant roots without fallback or Git mutations", async (t) => {
  const f = await prepared(t);
  const file = path.join(f.directory, "file");
  fs.writeFileSync(file, "user file");
  const before = execFileSync("git", ["-C", f.source, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  });
  for (const root of [
    "",
    "relative/path",
    path.join(f.directory, "missing"),
    file,
    process.platform === "win32" ? "/Users/foreign/root" : "C:\\CwmRoot\\workspaces",
  ]) {
    const saved = await f.local("PATCH", "/settings", { parentFolder: root });
    assert.equal(saved.response.statusCode, 400, JSON.stringify(saved.body));
    assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
  }
  assert.equal(
    execFileSync("git", ["-C", f.source, "worktree", "list", "--porcelain"], { encoding: "utf8" }),
    before,
  );
  assert.equal((await f.central("GET", "/workspaces")).body.length, 1);
});

test("creation uses the selected assistant root and keeps paths out of shared definitions", async (t) => {
  const f = await prepared(t);
  const root = path.join(f.directory, "用户 workspaces");
  fs.mkdirSync(root);
  assert.equal(
    (await f.local("PATCH", "/settings", { parentFolder: root })).response.statusCode,
    200,
  );
  assert.equal((await f.execute()).state, "succeeded");
  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  assert.equal(
    fs.realpathSync(path.dirname(detail.workspaceFile)),
    fs.realpathSync(path.join(root, "cw-sample")),
  );
  assert.equal(
    execFileSync("git", ["-C", detail.folders[0].path, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim(),
    "feature/test",
  );
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
  assert.equal(
    JSON.stringify((await f.central("GET", `/workspaces/${f.id}/definition`)).body).includes(root),
    false,
  );
});

test("a selected root removed while a local job is queued is not recreated or replaced", async (t) => {
  const f = await prepared(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const held = f.jobs.exclusive(() => gate);
  const intent = (
    await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
      requestId: "queued",
      browserId: f.browserId,
      deviceId: f.store.state.identity.id,
      bindingId: f.binding.bindingId,
    })
  ).body;
  assert.equal((await f.local("POST", "/jobs", intent)).response.statusCode, 200);
  fs.rmdirSync(f.store.state.root);
  release();
  await held;
  await f.jobs.idle();
  assert.equal((await f.local("GET", "/jobs/queued")).body.state, "failed");
  assert.equal(fs.existsSync(f.store.state.root), false);
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
  assert.equal((await f.central("GET", `/workspaces/${f.id}/definition`)).body.id, f.id);
});
