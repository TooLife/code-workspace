import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildServer } from "./helpers/server.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function settingsPayload(parentFolder, catalogFile = path.join(parentFolder, "repos.yaml")) {
  return {
    parentFolder,
    catalogFile,
    workspaceSources: [],
    tools: { vscode: "code", cursor: "cursor", claude: "claude", codex: "codex" },
  };
}

test("repository POST persists in the active database across restart and preserves legacy YAML", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-custom-catalog-post-"));
  const parent = path.join(root, "managed");
  const repositoryPath = path.join(root, "repo-added");
  const customCatalog = path.join(root, "custom-repos.yaml");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(parent);
  fs.mkdirSync(repositoryPath);
  fs.writeFileSync(customCatalog, `parent: "${parent}"\nbase: main\nrepos: {}\n`);
  fs.writeFileSync(
    settingsFile,
    `${JSON.stringify(settingsPayload(parent, customCatalog), null, 2)}\n`,
  );
  const legacyCatalog = fs.readFileSync(customCatalog, "utf8");
  let app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const created = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: { alias: "repo-added", remoteUrl: "https://example.com/added.git" },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
  assert.equal(fs.existsSync(path.join(parent, "repos.yaml")), false);
  const stored = app.workbench.contexts
    .current()
    .db.prepare("SELECT canonical_path AS path FROM repositories WHERE alias = ?")
    .get("repo-added");
  assert.equal(stored.path, "");
  assert.equal((await app.inject({ method: "GET", url: "/api/repositories" })).json()[0].path, "");
  await app.close();
  app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  const listed = await app.inject({ method: "GET", url: "/api/repositories" });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().length, 1);
  assert.equal(listed.json()[0].id, created.json().id);
  assert.equal(listed.json()[0].path, "");
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
});

test("repository POST accepts a remote URL without a local path", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-remote-only-post-"));
  const parent = path.join(root, "managed");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(parent);
  fs.writeFileSync(settingsFile, `${JSON.stringify(settingsPayload(parent), null, 2)}\n`);
  const app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });

  const missing = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: { alias: "ms-price" },
  });
  assert.equal(missing.statusCode, 201, missing.body);
  await app.inject({ method: "DELETE", url: "/api/repositories/" + missing.json().id });

  const created = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: {
      alias: "ms-price",
      remoteUrl: "https://e.coding.net/baiguokeji/GDSPYDIEP/ms-price.git",
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.alias, "ms-price");
  assert.equal(body.path, "");
  assert.equal(body.remoteUrl, "https://e.coding.net/baiguokeji/GDSPYDIEP/ms-price.git");
  assert.equal(body.reviewEnabled, 1);

  const listed = (await app.inject({ method: "GET", url: "/api/repositories" })).json();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].remoteUrl, body.remoteUrl);

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: {
      alias: "ms-price",
      remoteUrl: "https://e.coding.net/baiguokeji/GDSPYDIEP/ms-price.git",
    },
  });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  await app.close();
});

test("repository PATCH persists in the active database across restart without reimporting legacy YAML", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-custom-catalog-patch-"));
  const parent = path.join(root, "managed");
  const oldPath = path.join(root, "repo-old");
  const newPath = path.join(root, "repo-new");
  const customCatalog = path.join(root, "custom-repos.yaml");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(parent);
  fs.mkdirSync(oldPath);
  fs.mkdirSync(newPath);
  fs.writeFileSync(
    customCatalog,
    [
      `parent: "${parent}"`,
      "base: main",
      "repos:",
      "  repo-existing:",
      `    path: "${oldPath}"`,
      "    last_from_mode: worktree",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    settingsFile,
    `${JSON.stringify(settingsPayload(parent, customCatalog), null, 2)}\n`,
  );
  const legacyCatalog = fs.readFileSync(customCatalog, "utf8");
  let app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repository = (await app.inject({ method: "GET", url: "/api/repositories" })).json()[0];
  assert.equal(repository.path, "");

  const updated = await app.inject({
    method: "PATCH",
    url: `/api/repositories/${repository.id}`,
    payload: { subpath: "packages/api" },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
  const stored = app.workbench.contexts
    .current()
    .db.prepare("SELECT subpath FROM repositories WHERE alias = ?")
    .get("repo-existing");
  assert.deepEqual(stored, { subpath: "packages/api" });
  assert.equal(fs.existsSync(path.join(parent, "repos.yaml")), false);
  const reindexed = (await app.inject({ method: "GET", url: "/api/repositories" })).json()[0];
  assert.equal(reindexed.path, "");
  assert.equal(reindexed.subpath, "packages/api");
  await app.close();
  app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  const listed = await app.inject({ method: "GET", url: "/api/repositories" });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().length, 1);
  assert.equal(listed.json()[0].id, repository.id);
  assert.equal(listed.json()[0].path, "");
  assert.equal(listed.json()[0].subpath, "packages/api");
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
});

import { prepared } from "./helpers/prepared-workspace.mjs";
import { StateStore } from "../apps/assistant/src/state.ts";

test("assistant settings persist external import sources without server indexing", async (t) => {
  const f = await prepared(t);
  const external = path.join(f.directory, "external");
  fs.mkdirSync(external);
  const file = path.join(external, "existing.code-workspace");
  fs.writeFileSync(
    file,
    JSON.stringify({
      folders: [{ name: "demo", path: f.source }],
      settings: { "codeWorkspace.name": "existing" },
    }),
  );
  const response = await f.local("PATCH", "/settings", { workspaceSources: [external] });
  assert.equal(response.response.statusCode, 200);
  assert.deepEqual(new StateStore(f.store.directory).state.workspaceSources, [
    fs.realpathSync(external),
  ]);
  const candidates = (await f.local("GET", "/imports")).body;
  assert.equal(candidates.length, 1);
  assert.equal(fs.realpathSync(candidates[0].file), fs.realpathSync(file));
  assert.equal(
    (await f.central("GET", "/workspaces")).body.length,
    1,
    "scan does not register shared objects implicitly",
  );
});

test("assistant settings reject relative and missing sources atomically", async (t) => {
  const f = await prepared(t);
  const before = fs.readFileSync(f.store.file, "utf8");
  for (const source of ["relative/path", path.join(f.directory, "missing")]) {
    const result = await f.local("PATCH", "/settings", {
      workspaceSources: [source],
      tools: { cursor: "invalid" },
    });
    assert.equal(result.response.statusCode, 400);
    assert.equal(fs.readFileSync(f.store.file, "utf8"), before);
  }
});

test("changing local roots does not hot-switch shared accounts, requirements or definitions", async (t) => {
  const f = await prepared(t);
  const context = f.center.workbench.contexts.current();
  await f.central("POST", "/requirements", { key: "REQ-STABLE", title: "Keep across local roots" });
  const first = f.store.state.root;
  const second = path.join(f.directory, "second");
  fs.mkdirSync(second);
  for (const root of [second, first]) {
    assert.equal(
      (await f.local("PATCH", "/settings", { parentFolder: root })).response.statusCode,
      200,
    );
    assert.equal(f.center.workbench.contexts.current(), context);
    assert.equal((await f.central("GET", "/requirements")).body[0].key, "REQ-STABLE");
    assert.equal((await f.central("GET", `/workspaces/${f.id}/definition`)).body.id, f.id);
  }
});

test("a failed assistant configuration preserves local settings and shared writes", async (t) => {
  const f = await prepared(t);
  const before = fs.readFileSync(f.store.file, "utf8");
  const result = await f.local("PATCH", "/settings", {
    parentFolder: path.join(f.directory, "missing"),
    git: "invalid-relative-executable",
  });
  assert.equal(result.response.statusCode, 400);
  assert.equal(fs.readFileSync(f.store.file, "utf8"), before);
  assert.equal(
    (await f.central("POST", "/requirements", { key: "REQ-AFTER", title: "Still writable" }))
      .response.status,
    201,
  );
});

test("center rejects local filesystem endpoints with a recoverable assistant error", async (t) => {
  const f = await prepared(t);
  for (const [method, endpoint, payload] of [
    ["PATCH", "/settings", { parentFolder: f.store.state.root }],
    ["POST", "/dialogs/select-directory", {}],
    ["POST", "/settings/tools/detect", {}],
    ["POST", "/launches", { workspaceId: f.id, ide: "cursor" }],
  ]) {
    const result = await f.central(method, endpoint, payload);
    assert.equal(result.response.status, 409, endpoint);
    assert.equal(result.body.code, "ASSISTANT_REQUIRED");
  }
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
});

test("repository definitions reject browser absolute paths without creating server files", async (t) => {
  const f = await prepared(t);
  for (const value of [f.source, "C:\\Users\\tester\\repo"]) {
    const result = await f.central("POST", "/repositories", { alias: "unsafe", path: value });
    assert.equal(result.response.status, 400);
  }
  assert.equal((await f.central("GET", "/repositories")).body.length, 1);
});

test("import validates every repository before changing persistent mappings", async (t) => {
  const f = await prepared(t);
  const file = path.join(f.store.state.root, "existing.code-workspace");
  fs.writeFileSync(
    file,
    JSON.stringify({
      folders: [{ name: "demo", path: f.source }],
      settings: { "codeWorkspace.name": "existing" },
    }),
  );
  await f.local("PATCH", "/settings", { workspaceSources: [file] });
  const definition = (await f.central("GET", `/workspaces/${f.id}/definition`)).body;
  const before = fs.readFileSync(f.store.file, "utf8");
  const invalid = await f.local("POST", "/imports/adopt", { file, definition });
  assert.equal(invalid.response.statusCode, 400, "actual main differs from feature/test");
  assert.equal(fs.readFileSync(f.store.file, "utf8"), before);
  await f.central(
    "PUT",
    `/workspaces/${f.id}/repositories`,
    { ...f.payload, repositories: [{ repositoryId: f.repo.id, branch: "main", mode: "checkout" }] },
    { "Idempotency-Key": "import-edit" },
  );
  const current = (await f.central("GET", `/workspaces/${f.id}/definition`)).body;
  const adopted = await f.local("POST", "/imports/adopt", { file, definition: current });
  assert.equal(adopted.response.statusCode, 200, JSON.stringify(adopted.body));
  assert.equal((await f.local("GET", "/workspaces")).body[0].workspaceId, f.id);
  assert.equal(
    f.center.workbench.contexts
      .current()
      .db.prepare("SELECT state FROM workspace_mounts WHERE workspace_id=?")
      .get(f.id).state,
    "ready",
  );
});
