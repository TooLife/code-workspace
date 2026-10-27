import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

test("Workspace list exposes live requirement labels and supports searching them", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-list-requirement-"));
  for (const slug of ["one", "two"]) {
    const directory = path.join(parent, "cw-" + slug);
    fs.mkdirSync(directory);
    fs.writeFileSync(
      path.join(directory, slug + ".code-workspace"),
      JSON.stringify({ folders: [], settings: {} }),
    );
  }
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
  const list = async (query) =>
    (await app.inject({ url: "/api/workspaces" + (query || "") })).json();
  const initial = await list();
  assert.equal(initial.length, 2);
  assert.ok(initial.every((w) => w.requirementKey === null && w.requirementTitle === null));
  const requirement = (
    await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "#34100", title: "独特需求标题" },
    })
  ).json();
  const firstId = initial[0].id;
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: `/api/requirements/${requirement.id}/workspace`,
        payload: { workspaceId: firstId },
      })
    ).statusCode,
    200,
  );
  const linked = (await list()).find((w) => w.id === firstId);
  assert.equal(linked.requirementId, requirement.id);
  assert.equal(linked.requirementKey, "#34100");
  assert.equal(linked.requirementTitle, "独特需求标题");
  assert.equal((await list("?q=" + encodeURIComponent("#34100")))[0].id, firstId);
  assert.equal((await list("?q=" + encodeURIComponent("独特需求标题")))[0].id, firstId);
  await app.inject({
    method: "PATCH",
    url: "/api/requirements/" + requirement.id,
    payload: { title: "更新的需求标题" },
  });
  assert.equal((await list()).find((w) => w.id === firstId).requirementTitle, "更新的需求标题");
  assert.equal((await list("?q=" + encodeURIComponent("独特需求标题"))).length, 0);
  const cancelled = await app.inject({
    method: "DELETE",
    url: "/api/requirements/" + requirement.id,
    payload: { confirmation: "#34100" },
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().cancelled, true);
  const archived = (await list("?includeArchived=true")).find((w) => w.id === firstId);
  assert.equal(archived.requirementId, requirement.id);
  assert.ok(archived.archivedAt, "the Workspace is archived together with its requirement");
  assert.equal(
    (await list()).some((w) => w.id === firstId),
    false,
    "cancelled Workspaces leave the default list",
  );
});
