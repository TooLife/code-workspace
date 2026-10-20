import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

test("virtual workspaces preserve database bindings across indexing and restart without local resources", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-virtual-"));
  const options = {
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  };
  let app = await buildServer(options);
  const request = async (method, url, payload) =>
    app.inject({ method, url: "/api" + url, payload });
  try {
    const req = (
      await request("POST", "/requirements", { key: "REQ-VIRTUAL", title: "Team work" })
    ).json();
    const dayhandle = (
      await request("POST", "/repositories", {
        alias: "dayhandle-ms",
        remoteUrl: "https://example.com/dayhandle-ms.git",
      })
    ).json();
    const supply = (
      await request("POST", "/repositories", {
        alias: "supply-goods-ms",
        remoteUrl: "https://example.com/supply-goods-ms.git",
      })
    ).json();
    const beforeFiles = fs.readdirSync(parent);
    const body = {
      name: "Team Workspace",
      repositories: [
        { repositoryId: dayhandle.id, branch: "prod_zhh_20260904" },
        { repositoryId: supply.id, branch: "prod_zhh_20260907" },
      ],
    };
    const rejected = await request("POST", "/requirements/" + req.id + "/virtual-workspace", {
      name: "Rejected",
      repositories: [{ alias: "new-repo", branch: "main" }],
    });
    assert.equal(rejected.statusCode, 400, rejected.body);
    const result = await request("POST", "/requirements/" + req.id + "/virtual-workspace", body);
    assert.equal(result.statusCode, 201, result.body);
    const ws = result.json().workspace;
    assert.equal(ws.kind, "virtual");
    assert.equal(ws.filePath, "");
    assert.equal(ws.repositories.length, 2);
    assert.deepEqual(fs.readdirSync(parent), beforeFiles);
    app.workbench.contexts.current().reindex();
    const listed = (await request("GET", "/requirements")).json()[0];
    assert.equal(listed.repositoryCount, 2);
    assert.deepEqual(listed.workspaceRepositories, ["dayhandle-ms", "supply-goods-ms"]);
    assert.equal(
      (await request("POST", "/launches", { workspaceId: ws.id, ide: "vscode", agent: "none" }))
        .statusCode,
      409,
    );
    const plan = { operation: "create", releaseDate: "2026-12-01", requirementIds: [req.id] };
    const preview = await request("POST", "/release-plans/preview", plan);
    assert.equal(preview.statusCode, 200, preview.body);
    const createdVersion = await request("POST", "/versions", {
      ...plan,
      token: preview.json().token,
    });
    assert.equal(createdVersion.statusCode, 201, createdVersion.body);
    const version = createdVersion.json();
    assert.equal(version.repositories.length, 2);
    assert.deepEqual(version.repositories.find((r) => r.alias === "dayhandle-ms").branches, [
      "prod_zhh_20260904",
    ]);
    const repo = (await request("GET", "/repositories/" + version.repositories[0].id)).json();
    assert.equal(repo.requirements[0].id, req.id);
    const update = await request("POST", "/requirements/" + req.id + "/virtual-workspace", {
      ...body,
      repositories: [body.repositories[0], { ...body.repositories[0], branch: "feature/second" }],
    });
    assert.equal(update.statusCode, 200);
    assert.equal(update.json().workspace.id, ws.id);
    const updatedList = (await request("GET", "/requirements")).json()[0];
    assert.equal(updatedList.repositoryCount, 1);
    assert.deepEqual(updatedList.workspaceRepositories, ["dayhandle-ms"]);
    assert.deepEqual(
      (await request("GET", "/versions/" + version.id)).json().repositories[0].branches,
      ["feature/second", "prod_zhh_20260904"],
    );
    await app.close();
    app = await buildServer(options);
    assert.equal((await request("GET", "/workspaces/" + ws.id)).json().kind, "virtual");
    assert.equal(
      (await request("GET", "/requirements/" + req.id)).json().workspace.repositories.length,
      2,
    );
    assert.deepEqual(app.workbench.contexts.current().db.pragma("foreign_key_check"), []);
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
