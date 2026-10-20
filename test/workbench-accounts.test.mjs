import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-account-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return {
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    watch: false,
  };
}
const page = { host: "127.0.0.1:46321", origin: "http://127.0.0.1:46321" };
const call = (app, method, url, payload, cookie) =>
  app.inject({ method, url, payload, headers: cookie ? { ...page, cookie } : page });

test("first account, invite registration, per-user settings and workspace creator", async (t) => {
  const app = await buildServer(fixture(t));
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/api/settings" })).json().code, "LOGIN_REQUIRED");
  assert.equal(
    (
      await call(app, "POST", "/api/auth/register", {
        username: "bob",
        password: "password1",
        code: "NONE",
      })
    ).statusCode,
    409,
  );

  const setup = await call(app, "POST", "/api/auth/setup", {
    username: "ada",
    password: "password1",
  });
  assert.equal(setup.statusCode, 200, setup.body);
  const ada = setup.headers["set-cookie"].split(";")[0];
  assert.equal((await call(app, "GET", "/api/settings", undefined, ada)).json().parentFolder, "");
  const saved = await call(
    app,
    "PATCH",
    "/api/settings",
    { parentFolder: fixtureParent(app), workspaceSources: [], tools: { cursor: "cursor" } },
    ada,
  );
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().tools.cursor, "cursor");

  const invite = await call(app, "POST", "/api/auth/invites", {}, ada);
  assert.equal(invite.statusCode, 200, invite.body);
  const listed = await call(app, "GET", "/api/auth/invites", undefined, ada);
  assert.equal(listed.json()[0].code, invite.json().code);
  assert.equal(listed.json()[0].usedAt, null);

  const again = await call(app, "POST", "/api/auth/setup", {
    username: "other",
    password: "password1",
  });
  assert.equal(again.statusCode, 409);
  const missing = await call(app, "POST", "/api/auth/register", {
    username: "bea",
    password: "password2",
    code: "WRONG",
  });
  assert.equal(missing.statusCode, 400);
  const registered = await call(app, "POST", "/api/auth/register", {
    username: "bea",
    password: "password2",
    code: invite.json().code,
  });
  assert.equal(registered.statusCode, 200, registered.body);
  const bea = registered.headers["set-cookie"].split(";")[0];
  assert.equal(
    (await call(app, "GET", "/api/auth/invites", undefined, ada)).json()[0].usedBy,
    "bea",
  );
  const reused = await call(app, "POST", "/api/auth/register", {
    username: "cam",
    password: "password3",
    code: invite.json().code,
  });
  assert.equal(reused.statusCode, 400);
  const badLogin = await call(app, "POST", "/api/auth/login", {
    username: "bea",
    password: "nope",
  });
  assert.equal(badLogin.statusCode, 401);

  const beaSettings = await call(app, "GET", "/api/settings", undefined, bea);
  assert.equal(beaSettings.json().parentFolder, "");
  assert.notEqual(beaSettings.json().tools.cursor, undefined);
  for (const [cookie, platform] of [
    [bea, "feishu"],
    [ada, "wecom"],
  ]) {
    const response = await call(
      app,
      "PATCH",
      "/api/settings/notifications/review",
      { platform, clear: true },
      cookie,
    );
    assert.equal(response.statusCode, 200, response.body);
  }
  assert.equal(
    (await call(app, "GET", "/api/settings/notifications", undefined, bea)).json().review.platform,
    "feishu",
  );
  assert.equal(
    (await call(app, "GET", "/api/settings/notifications", undefined, ada)).json().review.platform,
    "wecom",
  );
  for (const [method, url] of [
    ["GET", "/api/settings/ai"],
    ["PATCH", "/api/settings/ai"],
    ["POST", "/api/settings/ai/models"],
    ["POST", "/api/settings/ai/test"],
  ]) {
    const response = await call(app, method, url, method === "GET" ? undefined : {}, ada);
    assert.equal(response.statusCode, 404, `${method} ${url}: ${response.body}`);
  }

  assert.equal(
    (await call(app, "POST", "/api/workspaces", { slug: "empty-root", repositories: [] }, bea))
      .statusCode,
    400,
  );
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-user-root-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  assert.equal(
    (await call(app, "PATCH", "/api/settings", { parentFolder: folder, workspaceSources: [] }, bea))
      .statusCode,
    200,
  );

  const req = await call(
    app,
    "POST",
    "/api/requirements",
    { key: "REQ-OWNER", title: "Owner" },
    bea,
  );
  const repo = await call(
    app,
    "POST",
    "/api/repositories",
    { alias: "demo", remoteUrl: "https://example.com/demo.git" },
    bea,
  );
  const virtual = await call(
    app,
    "POST",
    "/api/requirements/" + req.json().id + "/virtual-workspace",
    { name: "owned", repositories: [{ repositoryId: repo.json().id, branch: "main" }] },
    bea,
  );
  assert.equal(virtual.statusCode, 201, virtual.body);
  const workspaces = await call(app, "GET", "/api/workspaces", undefined, bea);
  const owned = workspaces.json().find((item) => item.slug === "owned");
  assert.equal(owned.creatorName, "bea");
  const reindexed = await call(app, "GET", "/api/workspaces", undefined, bea);
  assert.equal(reindexed.json().find((item) => item.slug === "owned").creatorName, "bea");

  await call(app, "POST", "/api/auth/logout", {}, ada);
  assert.equal((await call(app, "GET", "/api/settings", undefined, ada)).statusCode, 401);
});

function fixtureParent(app) {
  return app.workbench.contexts.current().parent;
}

test("workspace locality follows the signed-in user's workbench root", async (t) => {
  const app = await buildServer(fixture(t));
  t.after(() => app.close());
  const ada = (
    await call(app, "POST", "/api/auth/setup", { username: "ada", password: "password1" })
  ).headers["set-cookie"].split(";")[0];
  const invite = await call(app, "POST", "/api/auth/invites", {}, ada);
  const bea = (
    await call(app, "POST", "/api/auth/register", {
      username: "bea",
      password: "password2",
      code: invite.json().code,
    })
  ).headers["set-cookie"].split(";")[0];
  const adaRoot = fixtureParent(app);
  const beaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-bea-root-"));
  t.after(() => fs.rmSync(beaRoot, { recursive: true, force: true }));
  const slug = "shared-desk";
  const directory = path.join(adaRoot, "cw-" + slug);
  fs.mkdirSync(directory);
  const file = path.join(directory, "cw-" + slug + ".code-workspace");
  fs.writeFileSync(file, "{}\n");
  assert.equal(
    (
      await call(
        app,
        "PATCH",
        "/api/settings",
        { parentFolder: adaRoot, workspaceSources: [] },
        ada,
      )
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await call(
        app,
        "PATCH",
        "/api/settings",
        { parentFolder: beaRoot, workspaceSources: [] },
        bea,
      )
    ).statusCode,
    200,
  );
  const adaListed = await call(app, "GET", "/api/workspaces", undefined, ada);
  const beaListed = await call(app, "GET", "/api/workspaces", undefined, bea);
  assert.equal(adaListed.statusCode, 200, adaListed.body);
  assert.equal(beaListed.statusCode, 200, beaListed.body);
  const adaList = adaListed.json();
  const beaList = beaListed.json();
  assert.equal(adaList.find((item) => item.slug === slug).kind, "local");
  assert.match(adaList.find((item) => item.slug === slug).filePath, /shared-desk\.code-workspace$/);
  assert.equal(beaList.find((item) => item.slug === slug).kind, "local");
  const foreign =
    process.platform === "win32"
      ? "/Users/jason-winwin/Documents/code-workspaces"
      : "C:\\Users\\jason-winwin\\Documents\\code-workspaces";
  assert.equal(
    (
      await call(
        app,
        "PATCH",
        "/api/settings",
        { parentFolder: foreign, workspaceSources: [] },
        bea,
      )
    ).statusCode,
    200,
  );
  assert.equal(
    (await call(app, "GET", "/api/workspaces", undefined, bea))
      .json()
      .find((item) => item.slug === slug).kind,
    "local",
  );
  const removed = await call(
    app,
    "DELETE",
    "/api/workspaces/" + adaList.find((item) => item.slug === slug).id,
    { confirmation: slug },
    bea,
  );
  assert.equal(removed.statusCode, 409, removed.body);
  assert.equal(fs.existsSync(file), true);
});

test("user workbench root from another operating system is stored without local stat", async (t) => {
  const app = await buildServer(fixture(t));
  t.after(() => app.close());
  const setup = await call(app, "POST", "/api/auth/setup", {
    username: "ada",
    password: "password1",
  });
  const ada = setup.headers["set-cookie"].split(";")[0];
  const foreign =
    process.platform === "win32"
      ? "/Users/jason-winwin/Documents/code-workspaces"
      : "C:\\Users\\jason-winwin\\Documents\\code-workspaces";
  const saved = await call(
    app,
    "PATCH",
    "/api/settings",
    {
      parentFolder: foreign,
      workspaceSources: [foreign],
      tools: { cursor: foreign + "\\cursor.exe" },
    },
    ada,
  );
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().parentFolder, foreign);
  assert.equal(saved.json().workspaceSources[0], foreign);
  const reports = saved.json().paths.reports;
  assert.equal(
    reports,
    process.platform === "win32"
      ? foreign + "/.workbench/reports"
      : foreign + "\\.workbench\\reports",
  );
  assert.equal(
    (await call(app, "GET", "/api/settings", undefined, ada)).json().paths.reports,
    reports,
  );
  const created = await call(
    app,
    "POST",
    "/api/workspaces",
    { slug: "foreign-root", repositories: [] },
    ada,
  );
  assert.equal(created.statusCode, 400, created.body);
  assert.match(created.json().error, /至少关联一个仓库|仓库选择无效/);
  const missing = await call(
    app,
    "PATCH",
    "/api/settings",
    { parentFolder: path.join(os.tmpdir(), "cwm-missing-" + Date.now()), workspaceSources: [] },
    ada,
  );
  assert.equal(missing.statusCode, 400, missing.body);
  assert.equal(
    (await call(app, "GET", "/api/settings", undefined, ada)).json().parentFolder,
    foreign,
  );
});

test("loading to local is not blocked by a directory outside the account root", async (t) => {
  const options = fixture(t);
  const app = await buildServer(options);
  t.after(() => app.close());
  const ada = (
    await call(app, "POST", "/api/auth/setup", { username: "ada", password: "password1" })
  ).headers["set-cookie"].split(";")[0];
  const foreign =
    process.platform === "win32"
      ? "/Users/jason-winwin/Documents/code-workspaces"
      : "C:\\Users\\jason-winwin\\Documents\\code-workspaces";
  assert.equal(
    (
      await call(
        app,
        "PATCH",
        "/api/settings",
        { parentFolder: foreign, workspaceSources: [] },
        ada,
      )
    ).statusCode,
    200,
  );
  const req = await call(app, "POST", "/api/requirements", { key: "REQ-LOAD", title: "Load" }, ada);
  const repo = await call(
    app,
    "POST",
    "/api/repositories",
    { alias: "demo", remoteUrl: "https://example.com/demo.git" },
    ada,
  );
  const slug = "already-there";
  const directory = path.join(options.parent, "cw-" + slug);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "cw-" + slug + ".code-workspace"), "{}\n");
  const db = app.workbench.contexts.current().db;
  db.prepare(
    "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind) VALUES (?, ?, ?, '', ?, ?, '{}', ?, 'local')",
  ).run(
    "host-copy",
    slug,
    path.join(directory, "cw-" + slug + ".code-workspace"),
    Date.now(),
    req.json().id,
    new Date().toISOString(),
  );
  db.prepare(
    "INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES ('host-copy', ?, 'demo', '', 'main', '', 'worktree', 0, 0)",
  ).run(repo.json().id);
  const loaded = await call(
    app,
    "POST",
    "/api/requirements/" + req.json().id + "/workspace",
    {
      materialize: true,
      sourceWorkspaceId: "host-copy",
      slug,
      repositories: [{ repositoryId: repo.json().id, branch: "main", mode: "worktree" }],
    },
    ada,
  );
  assert.equal(loaded.statusCode, 202, loaded.body);
  let job;
  for (let index = 0; index < 50; index += 1) {
    job = (await call(app, "GET", "/api/jobs/" + loaded.json().jobId, undefined, ada)).json();
    if (job.state === "succeeded" || job.state === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(job.state, "succeeded", JSON.stringify(job));
  const created = db
    .prepare("SELECT workspace_file FROM workspaces WHERE id = ?")
    .get(job.result.workspaceId);
  assert.equal(String(created.workspace_file).startsWith(foreign), true, created.workspace_file);
  assert.equal(fs.existsSync(path.join(directory, "cw-" + slug + ".code-workspace")), true);
});
