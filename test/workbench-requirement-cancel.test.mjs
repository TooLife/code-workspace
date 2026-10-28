import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

async function withApp(run) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-req-cancel-"));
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

async function createRequirement(app, key, title = key) {
  return (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key, title, contentMd: "body", acceptanceItems: [{ content: "acc" }] },
    })
  ).json();
}

/** A local workspace directory bound to a fresh requirement. */
async function bindLocalWorkspace(app, parent, db, requirementId, slug) {
  const folder = path.join(parent, "cw-" + slug);
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(folder, "cw-" + slug + ".code-workspace"),
    JSON.stringify({ folders: [], settings: { "codeWorkspace.name": slug } }),
  );
  const id = "ws-" + slug;
  db.prepare(
    "INSERT INTO workspaces(id,slug,workspace_file,description,mtime,snapshot_json,updated_at,kind) VALUES (?,?,?,'',?,'{}',?,'local')",
  ).run(
    id,
    slug,
    path.join(folder, "cw-" + slug + ".code-workspace"),
    Date.now(),
    new Date().toISOString(),
  );
  const bind = await app.inject({
    method: "PUT",
    url: "/api/requirements/" + requirementId + "/workspace",
    payload: { workspaceId: id },
  });
  assert.equal(bind.statusCode, 200, bind.body);
  return { folder, workspace: { id } };
}

test("cancelling archives the requirement and its workspace without deleting anything", async () => {
  await withApp(async (app, parent, db) => {
    const req = await createRequirement(app, "REQ-CANCEL");
    const { folder, workspace } = await bindLocalWorkspace(app, parent, db, req.id, "keep");
    createVersion(db, { id: "ver-open", name: "V-OPEN", requirementId: req.id });
    // A branch mount, so the review input has something the cancelled requirement owns.
    db.prepare(
      "INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at) VALUES ('repo-1','supply-goods-ms','/tmp/supply-goods-ms','','x',?)",
    ).run(new Date().toISOString());
    db.prepare(
      "INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode) VALUES (?,'repo-1','tzj_prod_classrel_platformtype','','worktree')",
    ).run(req.id);

    const wrong = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "WRONG" },
    });
    assert.equal(wrong.statusCode, 400);
    assert.match(wrong.json().error, /请输入完整需求编号确认取消/);

    const missing = await app.inject({
      method: "DELETE",
      url: "/api/requirements/missing",
      payload: { confirmation: "REQ-CANCEL" },
    });
    assert.equal(missing.statusCode, 404);

    const result = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-CANCEL" },
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().cancelled, true);
    assert.ok(result.json().cancelledAt);

    // Nothing is deleted: the requirement, its acceptance items and its version link survive.
    assert.ok(db.prepare("SELECT id FROM requirements WHERE id = ?").get(req.id));
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM acceptance_items WHERE requirement_id = ?").get(req.id)
        .n,
      1,
    );
    assert.ok(
      db
        .prepare("SELECT version_id FROM version_requirements WHERE requirement_id = ?")
        .get(req.id),
    );
    assert.equal(fs.existsSync(path.join(folder, "cw-keep.code-workspace")), true);

    // It leaves the working lists and shows up as cancelled.
    const listed = (await app.inject({ method: "GET", url: "/api/requirements" })).json();
    assert.equal(
      listed.some((item) => item.id === req.id),
      false,
    );
    const workspaces = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
    assert.equal(
      workspaces.some((item) => item.id === workspace.id),
      false,
    );
    const archives = (await app.inject({ method: "GET", url: "/api/archives" })).json();
    const archived = archives.requirements.find((item) => item.id === req.id);
    assert.ok(archived, "cancelled requirement appears in the archive center");
    assert.ok(archived.cancelledAt);
    assert.equal(archived.workspaces.length, 1);

    const detail = (await app.inject({ method: "GET", url: "/api/requirements/" + req.id })).json();
    assert.ok(detail.cancelledAt);
    assert.ok(detail.archivedAt);

    // It also leaves the version it belongs to, and the version stops counting it.
    const version = (await app.inject({ method: "GET", url: "/api/versions/ver-open" })).json();
    assert.equal(
      version.requirements.some((item) => item.id === req.id),
      false,
      "a cancelled requirement is not listed under its version",
    );
    const versions = (await app.inject({ method: "GET", url: "/api/versions" })).json();
    assert.equal(
      versions.find((item) => item.id === "ver-open").requirementCount,
      0,
      "the version counter ignores cancelled requirements",
    );

    // The review input drives the report, so it must not carry the cancelled requirement or
    // its branches either; otherwise the audit still reports them as part of the release.
    const auditInput = (
      await app.inject({ method: "GET", url: "/api/versions/ver-open/audit-input" })
    ).json();
    assert.equal(
      auditInput.snapshot.requirements.some((item) => item.id === req.id),
      false,
      "the review input drops the cancelled requirement",
    );
    assert.equal(
      auditInput.snapshot.mounts.some((mount) => mount.requirement_id === req.id),
      false,
      "the review input drops the cancelled requirement's branches",
    );

    // The archive preview counts what the version will actually take with it.
    const preview = (
      await app.inject({ method: "GET", url: "/api/versions/ver-open/archive-preview" })
    ).json();
    assert.equal(preview.requirementCount, 0);
    assert.equal(preview.workspaceCount, 0);

    // Once cancelled the requirement is archived, so the read-only guard answers first.
    const again = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-CANCEL" },
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().code, "ARCHIVED_READ_ONLY");
  });
});

test("a requirement in a published version can still be cancelled", async () => {
  await withApp(async (app, _parent, db) => {
    const req = await createRequirement(app, "REQ-CANCEL-PUB", "Published");
    createVersion(db, {
      id: "ver-pub",
      name: "V-PUB",
      requirementId: req.id,
      publishedAt: new Date().toISOString(),
    });
    const result = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-CANCEL-PUB" },
    });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().cancelled, true);
    assert.equal(
      db.prepare("SELECT cancelled_at FROM requirements WHERE id = ?").get(req.id).cancelled_at
        .length > 0,
      true,
    );
  });
});

test("cancelling is still refused while archived or busy", async () => {
  await withApp(async (app, _parent, db) => {
    const archivedReq = await createRequirement(app, "REQ-CANCEL-ARCH", "Archived");
    createVersion(db, {
      id: "ver-arch",
      name: "V-ARCH",
      requirementId: archivedReq.id,
      archivedAt: new Date().toISOString(),
    });
    const archived = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + archivedReq.id,
      payload: { confirmation: "REQ-CANCEL-ARCH" },
    });
    assert.equal(archived.statusCode, 409);
    assert.equal(archived.json().code, "ARCHIVED_READ_ONLY");

    const busyReq = await createRequirement(app, "REQ-CANCEL-BUSY", "Busy");
    db.prepare(
      "INSERT INTO jobs(id, kind, state, input_json, created_at) VALUES ('job-busy', 'workspace.create', 'pending', ?, ?)",
    ).run(JSON.stringify({ requirementId: busyReq.id }), new Date().toISOString());
    const busy = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + busyReq.id,
      payload: { confirmation: "REQ-CANCEL-BUSY" },
    });
    assert.equal(busy.statusCode, 409);
    assert.match(busy.json().error, /请等待后台任务结束后再取消需求/);
  });
});

test("a cancelled requirement can be restored back into the working lists", async () => {
  await withApp(async (app, parent, db) => {
    const req = await createRequirement(app, "REQ-RESTORE");
    const { workspace } = await bindLocalWorkspace(app, parent, db, req.id, "restore");
    createVersion(db, { id: "ver-live", name: "V-LIVE", requirementId: req.id });
    await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-RESTORE" },
    });

    const restored = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/restore",
      payload: {},
    });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.json().restored, true);

    const listed = (await app.inject({ method: "GET", url: "/api/requirements" })).json();
    assert.ok(listed.some((item) => item.id === req.id));
    const workspaces = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
    assert.ok(workspaces.some((item) => item.id === workspace.id));
    const archives = (await app.inject({ method: "GET", url: "/api/archives" })).json();
    assert.equal(
      archives.requirements.some((item) => item.id === req.id),
      false,
    );

    const again = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/restore",
      payload: {},
    });
    assert.equal(again.statusCode, 409);
    assert.match(again.json().error, /需求未取消/);
  });
});

test("restoring a cancelled requirement asks for its archived version first", async () => {
  await withApp(async (app, _parent, db) => {
    const req = await createRequirement(app, "REQ-RESTORE-ARCH");
    createVersion(db, {
      id: "ver-arch2",
      name: "V-ARCH2",
      requirementId: req.id,
      archivedAt: new Date().toISOString(),
    });
    // The version archive alone already hides it; the restore endpoint must not undo that.
    const before = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/restore",
      payload: {},
    });
    assert.equal(before.statusCode, 409);
    assert.match(before.json().error, /需求未取消/);

    db.prepare("UPDATE requirements SET cancelled_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      req.id,
    );
    const result = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/restore",
      payload: {},
    });
    assert.equal(result.statusCode, 409);
    assert.match(result.json().error, /需求所属版本已归档/);
    assert.ok(
      db.prepare("SELECT cancelled_at FROM requirements WHERE id = ?").get(req.id).cancelled_at,
      "the requirement stays cancelled when the version is still archived",
    );
  });
});
