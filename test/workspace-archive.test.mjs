import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

test("unlinked local and virtual workspaces archive and restore without deleting files", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-workspace-archive-"));
  fs.mkdirSync(path.join(parent, "cw-free"));
  fs.writeFileSync(
    path.join(parent, "cw-free", "free.code-workspace"),
    JSON.stringify({ folders: [], settings: {} }),
  );
  fs.mkdirSync(path.join(parent, "cw-bound"));
  fs.writeFileSync(
    path.join(parent, "cw-bound", "bound.code-workspace"),
    JSON.stringify({ folders: [], settings: {} }),
  );
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  const db = app.workbench.contexts.current().db;
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, snapshot_json, updated_at, kind) VALUES (?, ?, ?, '', ?, '{}', ?, 'virtual')",
  ).run("virt-free", "virtual-free", "virtual:virt-free", Date.now(), now);
  const list = async (query = "") =>
    (await app.inject({ method: "GET", url: "/api/workspaces" + query })).json();
  const initial = await list();
  const free = initial.find((workspace) => workspace.slug === "free");
  const bound = initial.find((workspace) => workspace.slug === "bound");
  const virtual = initial.find((workspace) => workspace.slug === "virtual-free");
  assert.ok(free && bound && virtual);
  const requirement = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "REQ-KEEP", title: "仍在使用" },
    })
  ).json();
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: "/api/requirements/" + requirement.id + "/workspace",
        payload: { workspaceId: bound.id },
      })
    ).statusCode,
    200,
  );
  const linked = await app.inject({
    method: "POST",
    url: "/api/workspaces/" + bound.id + "/archive",
    payload: {},
  });
  assert.equal(linked.statusCode, 409);

  db.prepare(
    "INSERT INTO jobs(id, kind, state, input_json, logs_json, created_at) VALUES ('job-busy', 'workspace.update', 'running', ?, '[]', ?)",
  ).run(JSON.stringify({ workspaceId: virtual.id }), now);
  const busy = await app.inject({
    method: "POST",
    url: "/api/workspaces/" + virtual.id + "/archive",
    payload: {},
  });
  assert.equal(busy.statusCode, 409);
  db.prepare("UPDATE jobs SET state = 'succeeded' WHERE id = 'job-busy'").run();

  for (const workspace of [free, virtual]) {
    const archived = await app.inject({
      method: "POST",
      url: "/api/workspaces/" + workspace.id + "/archive",
      payload: {},
    });
    assert.equal(archived.statusCode, 200, archived.body);
    assert.ok(archived.json().archivedAt);
    const again = await app.inject({
      method: "POST",
      url: "/api/workspaces/" + workspace.id + "/archive",
      payload: {},
    });
    assert.equal(again.json().archivedAt, archived.json().archivedAt);
  }
  assert.equal(fs.existsSync(path.join(parent, "cw-free", "free.code-workspace")), true);
  assert.equal(
    (await list()).some((workspace) => workspace.id === free.id || workspace.id === virtual.id),
    false,
  );
  const hidden = await list("?includeArchived=true");
  assert.ok(hidden.find((workspace) => workspace.id === free.id).archivedAt);
  assert.ok(hidden.find((workspace) => workspace.id === virtual.id).archivedAt);
  const archives = (await app.inject({ method: "GET", url: "/api/archives" })).json();
  assert.deepEqual(archives.workspaces.map((workspace) => workspace.slug).sort(), [
    "free",
    "virtual-free",
  ]);
  const edit = await app.inject({
    method: "PUT",
    url: "/api/workspaces/" + free.id + "/repositories",
    headers: { "idempotency-key": "archived-edit" },
    payload: { slug: "free", repositories: [] },
  });
  assert.equal(edit.statusCode, 409);
  assert.equal(edit.json().code, "ARCHIVED_READ_ONLY");

  for (const workspace of [free, virtual]) {
    const restored = await app.inject({
      method: "POST",
      url: "/api/workspaces/" + workspace.id + "/restore",
      payload: {},
    });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.json().archivedAt, null);
  }
  const visible = await list();
  assert.ok(visible.some((workspace) => workspace.id === free.id));
  assert.ok(visible.some((workspace) => workspace.id === virtual.id));
  assert.equal(
    (await app.inject({ method: "GET", url: "/api/archives" })).json().workspaces.length,
    0,
  );
});
