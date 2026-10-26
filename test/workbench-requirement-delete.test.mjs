import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

async function withApp(run) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-req-del-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    await run(app, parent, app.workbench.contexts.current().db);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

function createVersion(db, { id, name, requirementId, publishedAt = null, archivedAt = null }) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO versions(id, name, notes_md, created_at, updated_at, release_date, schedule_order, published_at, archived_at) VALUES (?, ?, '', ?, ?, '2099-01-01', 0, ?, ?)",
  ).run(id, name, now, now, publishedAt, archivedAt);
  db.prepare(
    "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, 0)",
  ).run(id, requirementId);
}

test("deletes a requirement after key confirmation, unlinks unpublished versions, and retains local workspace files", async () => {
  await withApp(async (app, parent, db) => {
    const folder = path.join(parent, "cw-keep");
    fs.mkdirSync(folder);
    fs.writeFileSync(
      path.join(folder, "cw-keep.code-workspace"),
      JSON.stringify({ folders: [], settings: { "codeWorkspace.name": "keep" } }),
    );
    db.prepare(
      "INSERT INTO workspaces(id,slug,workspace_file,description,mtime,snapshot_json,updated_at,kind) VALUES (?,?,?,'',?,'{}',?,'virtual')",
    ).run("keep-id", "keep", "virtual:keep-id", Date.now(), new Date().toISOString());
    const workspace = (await app.inject({ method: "GET", url: "/api/workspaces" })).json()[0];
    assert.ok(workspace?.id);
    const req = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: {
          key: "REQ-DEL-KEEP",
          title: "Delete keep",
          contentMd: "body",
          acceptanceItems: [{ content: "acc" }],
        },
      })
    ).json();
    const bind = await app.inject({
      method: "PUT",
      url: "/api/requirements/" + req.id + "/workspace",
      payload: { workspaceId: workspace.id },
    });
    assert.equal(bind.statusCode, 200, bind.body);
    createVersion(db, { id: "ver-unpub", name: "V-UNPUB", requirementId: req.id });
    const denied = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "WRONG" },
    });
    assert.equal(denied.statusCode, 400);
    const missing = await app.inject({
      method: "DELETE",
      url: "/api/requirements/missing",
      payload: { confirmation: "REQ-DEL-KEEP" },
    });
    assert.equal(missing.statusCode, 404);
    const result = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-DEL-KEEP" },
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { deleted: true, workspaceRetained: true });
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/requirements/" + req.id })).statusCode,
      404,
    );
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/workspaces/" + workspace.id })).statusCode,
      200,
    );
    assert.equal(
      db.prepare("SELECT requirement_id FROM workspaces WHERE id = ?").get(workspace.id)
        .requirement_id,
      null,
    );
    assert.equal(fs.existsSync(path.join(folder, "cw-keep.code-workspace")), true);
    assert.ok(db.prepare("SELECT id FROM versions WHERE id = 'ver-unpub'").get());
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS n FROM version_requirements WHERE requirement_id = ?")
        .get(req.id).n,
      0,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM acceptance_items WHERE requirement_id = ?").get(req.id)
        .n,
      0,
    );
  });
});

test("retains shared Workspace definitions when deleting their requirement", async () => {
  await withApp(async (app) => {
    const req = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-DEL-VIRT", title: "Virtual delete" },
      })
    ).json();
    const repo = (
      await app.inject({
        method: "POST",
        url: "/api/repositories",
        payload: { alias: "demo-repo", remoteUrl: "https://example.com/demo-repo.git" },
      })
    ).json();
    const created = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/virtual-workspace",
      payload: { name: "virt-del", repositories: [{ repositoryId: repo.id, branch: "main" }] },
    });
    assert.equal(created.statusCode, 201, created.body);
    const workspaceId = created.json().workspace.id;
    const result = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-DEL-VIRT" },
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json(), { deleted: true, workspaceRetained: true });
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/workspaces/" + workspaceId })).statusCode,
      200,
    );
  });
});

test("rejects requirement deletion while published, archived, or busy", async () => {
  await withApp(async (app, _parent, db) => {
    const publishedReq = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-DEL-PUB", title: "Published" },
      })
    ).json();
    createVersion(db, {
      id: "ver-pub",
      name: "V-PUB",
      requirementId: publishedReq.id,
      publishedAt: new Date().toISOString(),
    });
    const published = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + publishedReq.id,
      payload: { confirmation: "REQ-DEL-PUB" },
    });
    assert.equal(published.statusCode, 409);
    assert.match(published.json().error, /已发布批次 V-PUB 不能删除需求/);

    const archivedReq = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-DEL-ARCH", title: "Archived" },
      })
    ).json();
    createVersion(db, {
      id: "ver-arch",
      name: "V-ARCH",
      requirementId: archivedReq.id,
      archivedAt: new Date().toISOString(),
    });
    const archived = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + archivedReq.id,
      payload: { confirmation: "REQ-DEL-ARCH" },
    });
    assert.equal(archived.statusCode, 409);
    assert.equal(archived.json().code, "ARCHIVED_READ_ONLY");

    const busyReq = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-DEL-BUSY", title: "Busy" },
      })
    ).json();
    db.prepare(
      "INSERT INTO jobs(id, kind, state, input_json, created_at) VALUES ('job-busy', 'workspace.create', 'pending', ?, ?)",
    ).run(JSON.stringify({ requirementId: busyReq.id }), new Date().toISOString());
    const busy = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + busyReq.id,
      payload: { confirmation: "REQ-DEL-BUSY" },
    });
    assert.equal(busy.statusCode, 409);
    assert.match(busy.json().error, /请等待后台任务结束后再删除/);
  });
});
