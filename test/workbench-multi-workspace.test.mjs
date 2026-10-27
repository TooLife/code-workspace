import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

test("one requirement can link several workspaces, and a workspace stays with one requirement", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-multi-ws-"));
  const folder = path.join(parent, "cw-local-one");
  fs.mkdirSync(folder);
  fs.writeFileSync(
    path.join(folder, "cw-local-one.code-workspace"),
    JSON.stringify({ folders: [], settings: {} }),
  );
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const req = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-MULTI", title: "Multiple workspaces" },
      })
    ).json();
    const repo = (
      await app.inject({
        method: "POST",
        url: "/api/repositories",
        payload: { alias: "multi-repo", remoteUrl: "https://example.com/multi-repo.git" },
      })
    ).json();
    const first = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/virtual-workspace",
      payload: { name: "virt-a", repositories: [{ repositoryId: repo.id, branch: "main" }] },
    });
    assert.equal(first.statusCode, 201, first.body);
    const second = await app.inject({
      method: "POST",
      url: "/api/requirements/" + req.id + "/virtual-workspace",
      payload: { name: "virt-b", repositories: [{ repositoryId: repo.id, branch: "dev" }] },
    });
    assert.equal(second.statusCode, 201, second.body);
    const detail = second.json();
    assert.deepEqual(detail.workspaces.map((item) => item.slug).sort(), ["virt-a", "virt-b"]);
    const listed = (await app.inject({ method: "GET", url: "/api/requirements" })).json();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].workspaceSlug, "virt-a、virt-b");
    const local = (await app.inject({ method: "GET", url: "/api/workspaces" }))
      .json()
      .find((item) => item.slug === "local-one");
    const bound = await app.inject({
      method: "PUT",
      url: "/api/requirements/" + req.id + "/workspace",
      payload: { workspaceId: local.id },
    });
    assert.equal(bound.statusCode, 200, bound.body);
    assert.equal(bound.json().workspaces.length, 3);
    const other = (
      await app.inject({
        method: "POST",
        url: "/api/requirements",
        payload: { key: "REQ-OTHER", title: "Other" },
      })
    ).json();
    const stolen = await app.inject({
      method: "PUT",
      url: "/api/requirements/" + other.id + "/workspace",
      payload: { workspaceId: local.id },
    });
    assert.equal(stolen.statusCode, 409);
    // Cancelling archives the requirement and its Workspaces; nothing is deleted or unbound.
    const cancelled = await app.inject({
      method: "DELETE",
      url: "/api/requirements/" + req.id,
      payload: { confirmation: "REQ-MULTI" },
    });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(cancelled.json().cancelled, true);
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/workspaces/" + first.json().workspace.id }))
        .statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/workspaces/" + local.id })).json()
        .requirementId,
      req.id,
    );
    const visible = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
    assert.equal(
      visible.some((item) => item.id === local.id),
      false,
      "cancelled Workspaces leave the working list",
    );
    assert.deepEqual(app.workbench.contexts.current().db.pragma("foreign_key_check"), []);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
