import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

test("existing workspace binds bidirectionally without overwriting other links or files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-binding-"));
  const folder = path.join(root, "cw-existing");
  fs.mkdirSync(folder);
  const file = path.join(folder, "cw-existing.code-workspace");
  const content = JSON.stringify({
    settings: {
      "codeWorkspace.repos": [{ alias: "repo-a" }, { alias: "repo-b" }, { alias: "repo-c" }],
    },
    folders: [
      { name: "repo-a", path: "repo-a" },
      { name: "repo-b", path: "repo-b" },
      { name: "repo-c", path: "repo-c" },
    ],
  });
  fs.writeFileSync(file, content);
  const app = await buildServer({
    parent: root,
    projectRoot: process.cwd(),
    settingsFile: path.join(root, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const ws = (await app.inject({ method: "GET", url: "/api/workspaces" })).json()[0];
    assert.ok(ws);
    const req = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "#33034", title: "Existing binding" },
      })
    ).json();
    const bind = await app.inject({
      method: "PUT",
      url: `/api/requirements/${req.id}/workspace`,
      payload: { workspaceId: ws.id },
    });
    assert.equal(bind.statusCode, 200, bind.body);
    assert.equal(bind.json().workspace.id, ws.id);
    const detail = (await app.inject({ method: "GET", url: `/api/workspaces/${ws.id}` })).json();
    assert.equal(detail.requirement.id, req.id);
    const listed = (await app.inject({ method: "GET", url: "/api/requirements" })).json();
    assert.equal(listed.find((r) => r.id === req.id).repositoryCount, 3);
    const plan = { operation: "create", releaseDate: "2026-12-01", requirementIds: [req.id] };
    const preview = await app.inject({
      method: "POST",
      url: "/api/release-plans/preview",
      payload: plan,
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const version = await app.inject({
      method: "POST",
      url: "/api/versions",
      payload: { ...plan, token: preview.json().token },
    });
    assert.equal(version.statusCode, 201, version.body);
    assert.equal(version.json().repositories.length, 3);
    const versionDetail = (
      await app.inject({ method: "GET", url: "/api/versions/" + version.json().id })
    ).json();
    assert.deepEqual(
      versionDetail.repositories.map((r) => r.alias),
      ["repo-a", "repo-b", "repo-c"],
    );
    const other = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "OTHER", title: "Other" },
      })
    ).json();
    const conflict = await app.inject({
      method: "PUT",
      url: `/api/requirements/${other.id}/workspace`,
      payload: { workspaceId: ws.id },
    });
    assert.equal(conflict.statusCode, 409);
    const context = app.workbench.contexts.current();
    assert.equal(
      context.db
        .prepare("SELECT COUNT(*) AS n FROM workspace_repositories WHERE workspace_id = ?")
        .get(ws.id).n,
      3,
    );
    assert.deepEqual(context.db.pragma("foreign_key_check"), []);
    context.db.prepare("UPDATE workspaces SET snapshot_json = '{}' WHERE id = ?").run(ws.id);
    const relational = (
      await app.inject({ method: "GET", url: "/api/workspaces/" + ws.id })
    ).json();
    assert.equal(relational.repositories.length, 3);
    const repository = (
      await app.inject({
        method: "GET",
        url: "/api/repositories/" + relational.repositories[0].repositoryId,
      })
    ).json();
    assert.equal(repository.requirements[0].id, req.id);
    const changed = JSON.parse(content);
    changed.settings["codeWorkspace.repos"][0].branch = "feature/relational";
    fs.writeFileSync(file, JSON.stringify(changed));
    context.reindex();
    const refreshed = (
      await app.inject({ method: "GET", url: "/api/versions/" + version.json().id })
    ).json();
    assert.deepEqual(
      refreshed.repositories.find((r) => r.alias === "repo-a").branches,
      [],
      "server file changes must not overwrite shared definitions",
    );
    assert.equal(
      context.db.prepare("SELECT requirement_id FROM workspaces WHERE id = ?").get(ws.id)
        .requirement_id,
      req.id,
    );
    fs.writeFileSync(file, content);
    assert.equal(fs.readFileSync(file, "utf8"), content);
    const invalid = await app.inject({
      method: "POST",
      url: `/api/requirements/${other.id}/workspace`,
      payload: {
        slug: "33034",
        repositories: [{ repositoryId: "missing", branch: "main", mode: "worktree" }],
      },
    });
    assert.equal(invalid.statusCode, 401);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
