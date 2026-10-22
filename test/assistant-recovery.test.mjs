import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { prepared } from "./helpers/prepared-workspace.mjs";
import { StateStore, scopeKey } from "../apps/assistant/src/state.ts";
import { queueMountReceipt, syncMountReceipts } from "../apps/assistant/src/mount-receipts.ts";
import { signMessage, createIdentityKeys } from "../packages/runtime/src/assistant/tokens.ts";

test("local removal persists an outbox and stale receipts cannot restore a deleted mount", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  const old = {
    id: "old",
    ...mount,
    deviceId: f.store.state.identity.id,
    sequence: f.store.state.mountSequence,
    state: "ready",
  };
  const db = f.center.workbench.contexts.current().db;
  assert.equal(
    db.prepare("SELECT state FROM workspace_mounts WHERE workspace_id=?").get(f.id).state,
    "ready",
  );
  const trusted = f.store.state.workbenches[f.origin];
  delete f.store.state.workbenches[f.origin];
  // Simulate the device-local mutation and atomic queued receipt while its center is unavailable.
  delete f.store.state.mounts[scopeKey(mount.workbenchId, mount.userId, mount.workspaceId)];
  queueMountReceipt(f.store, mount, "removed");
  await syncMountReceipts(f.store);
  const restored = new StateStore(f.store.directory);
  assert.equal(Object.keys(restored.state.mountReceipts).length, 1);
  assert.equal(Object.keys(restored.state.mounts).length, 0);
  restored.state.workbenches[f.origin] = trusted;
  await syncMountReceipts(restored);
  assert.equal(Object.keys(restored.state.mountReceipts).length, 0);
  const stale = await f.central("POST", "/assistant/mount-receipts", {
    receipt: signMessage(old, f.store.state.identity.privateKey),
  });
  assert.equal(stale.response.status, 200);
  assert.equal(
    db.prepare("SELECT state FROM workspace_mounts WHERE workspace_id=?").get(f.id).state,
    "removed",
  );
  assert.ok(
    fs.existsSync(mount.workspaceFile),
    "receipt syncing never repeats filesystem operations",
  );
});

test("real removal clears the device summary and leaves shared definition available", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const removed = await f.local("DELETE", `/workspaces/${f.id}`, {
    confirmation: "sample",
    discardChanges: true,
  });
  assert.equal(removed.response.statusCode, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.deleted, true);
  assert.equal((await f.central("GET", `/workspaces/${f.id}/definition`)).body.id, f.id);
  assert.equal(
    f.center.workbench.contexts
      .current()
      .db.prepare("SELECT state FROM workspace_mounts WHERE workspace_id=?")
      .get(f.id).state,
    "removed",
  );
  const deleted = await f.central("DELETE", `/workspaces/${f.id}`, {
    confirmation: "sample",
    discardChanges: true,
  });
  assert.equal(deleted.response.status, 200, JSON.stringify(deleted.body));
});

test("task ID collisions across workbenches and users cannot expose or replay an existing job", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const existing = f.store.state.jobs.operation;
  assert.throws(() => f.jobs.submit({ ...existing.intent, userId: "other-user" }), /任务/);
  assert.throws(() => f.jobs.submit({ ...existing.intent, workbenchId: "other-center" }), /任务/);
  assert.equal(f.store.state.jobs.operation, existing);
});

test("a second device mount cannot overwrite or remove the first device's summary", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  const second = createIdentityKeys();
  const db = f.center.workbench.contexts.current().db;
  db.prepare("INSERT INTO assistant_devices VALUES (?,?,?,?)").run(
    second.id,
    second.publicKey,
    "second",
    "win32",
  );
  db.prepare(
    "INSERT INTO assistant_bindings(id,device_id,user_id,browser_id) VALUES (?,?,?,?)",
  ).run("second-binding", second.id, mount.userId, "browser-two");
  const receipt = {
    id: "second",
    workbenchId: mount.workbenchId,
    userId: mount.userId,
    workspaceId: f.id,
    deviceId: second.id,
    revision: mount.revision,
    sequence: 1,
    state: "ready",
  };
  assert.equal(
    (
      await f.central("POST", "/assistant/mount-receipts", {
        receipt: signMessage(receipt, second.privateKey),
      })
    ).response.status,
    200,
  );
  assert.equal(
    (
      await f.central("POST", "/assistant/mount-receipts", {
        receipt: signMessage({ ...receipt, sequence: 2, state: "removed" }, second.privateKey),
      })
    ).response.status,
    200,
  );
  const rows = db
    .prepare("SELECT device_id,state FROM workspace_mounts WHERE workspace_id=?")
    .all(f.id);
  assert.equal(rows.find((row) => row.device_id === f.store.state.identity.id).state, "ready");
  assert.equal(rows.find((row) => row.device_id === second.id).state, "removed");
});

test("editing creates a new branch from the selected base and preserves dirty work on later edits", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const edit = (branch) =>
    f.central(
      "PUT",
      `/workspaces/${f.id}/repositories`,
      {
        ...f.payload,
        repositories: [
          {
            repositoryId: f.repo.id,
            branch,
            branchAction: "create",
            mode: "worktree",
            fromRef: "main",
          },
        ],
      },
      { "Idempotency-Key": branch },
    );
  assert.equal((await edit("feature/next")).response.status, 200);
  const changed = await f.execute("branch-edit");
  assert.equal(changed.state, "succeeded", JSON.stringify(changed));
  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  fs.writeFileSync(path.join(detail.folders[0].path, "file.txt"), "user changes\n");
  await edit("feature/dirty");
  assert.equal((await f.execute("dirty-edit")).state, "failed");
  assert.equal(
    fs.readFileSync(path.join(detail.folders[0].path, "file.txt"), "utf8"),
    "user changes\n",
  );
});

test("cancelled queued tasks preserve the shared definition and never mutate Git", async (t) => {
  const f = await prepared(t);
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const waiting = f.jobs.exclusive(() => hold);
  const intent = (
    await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
      requestId: "cancelled",
      browserId: f.browserId,
      deviceId: f.store.state.identity.id,
      bindingId: f.binding.bindingId,
    })
  ).body;
  await f.local("POST", "/jobs", intent);
  await f.local("POST", "/jobs/cancelled/cancel", {});
  release();
  await waiting;
  await f.jobs.idle();
  assert.equal((await f.local("GET", "/jobs/cancelled")).body.state, "cancelled");
  assert.deepEqual(fs.readdirSync(f.store.state.root), []);
  assert.equal((await f.central("GET", `/workspaces/${f.id}/definition`)).body.id, f.id);
});

test("database failure rolls back definition, repositories and idempotency record before local execution", async (t) => {
  const f = await prepared(t);
  const db = f.center.workbench.contexts.current().db;
  db.exec(
    "CREATE TRIGGER reject_fixture BEFORE INSERT ON workspace_repositories BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END;",
  );
  const failed = await f.central(
    "POST",
    "/workspaces",
    { ...f.payload, slug: "rollback" },
    { "Idempotency-Key": "rollback" },
  );
  assert.equal(failed.response.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE slug='rollback'").get().n, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM workspace_requests WHERE request_id='rollback'").get().n,
    0,
  );
  assert.deepEqual(fs.readdirSync(f.store.state.root), []);
  db.exec("DROP TRIGGER reject_fixture");
  assert.equal(
    (
      await f.central(
        "POST",
        "/workspaces",
        { ...f.payload, slug: "rollback" },
        { "Idempotency-Key": "rollback" },
      )
    ).response.status,
    201,
  );
});

test("an old delayed operation cannot roll back a newer local definition", async (t) => {
  const f = await prepared(t);
  const old = (
    await f.central("POST", `/workspaces/${f.id}/materialization-intents`, {
      requestId: "delayed",
      browserId: f.browserId,
      deviceId: f.store.state.identity.id,
      bindingId: f.binding.bindingId,
    })
  ).body;
  await f.central(
    "PUT",
    `/workspaces/${f.id}/repositories`,
    { ...f.payload, description: "new revision" },
    { "Idempotency-Key": "new-revision" },
  );
  assert.equal((await f.execute("newest")).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  const before = fs.readFileSync(mount.workspaceFile, "utf8");
  assert.equal((await f.local("POST", "/jobs", old)).response.statusCode, 200);
  await f.jobs.idle();
  assert.equal(f.store.state.jobs.delayed.state, "failed");
  assert.match(f.store.state.jobs.delayed.error, /过期/);
  assert.equal(fs.readFileSync(mount.workspaceFile, "utf8"), before);
});

test("restart reconciles a completed removal without deleting remaining files", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  const key = scopeKey(mount.workbenchId, mount.userId, mount.workspaceId);
  f.store.state.removals[key] = mount;
  f.store.save();
  const incomplete = new StateStore(f.store.directory, true);
  assert.ok(fs.existsSync(mount.workspaceFile));
  assert.ok(incomplete.state.removals[key]);
  // Emulate a process exit after the filesystem operation, before the state commit.
  const removed = await f.local("DELETE", `/workspaces/${f.id}`, {
    confirmation: "sample",
    discardChanges: true,
  });
  assert.equal(removed.body.deleted, true);
  incomplete.save();
  const recovered = new StateStore(f.store.directory, true);
  assert.equal(recovered.state.mounts[key], undefined);
  assert.equal(recovered.state.removals[key], undefined);
  assert.equal(Object.values(recovered.state.mountReceipts)[0].state, "removed");
});

test("mount receipt failures remain visible and event cursors resume after log truncation", async (t) => {
  const f = await prepared(t);
  assert.equal((await f.execute()).state, "succeeded");
  const mount = Object.values(f.store.state.mounts)[0];
  queueMountReceipt(f.store, mount, "ready");
  assert.equal((await f.local("GET", "/jobs/operation")).body.pendingSync, true);
  await syncMountReceipts(f.store);
  assert.equal((await f.local("GET", "/jobs/operation")).body.pendingSync, false);
  f.store.state.jobs.operation.logs = ["line 11", "line 12"];
  f.store.state.jobs.operation.logOffset = 10;
  const events = (await f.local("GET", "/jobs/operation/events?after=3")).body;
  assert.equal(events.truncated, true);
  assert.equal(events.cursor, 12);
  assert.deepEqual(
    events.events.map((event) => event.id),
    [11, 12],
  );
  assert.deepEqual((await f.local("GET", "/jobs/operation/events?after=12")).body.events, []);
});
