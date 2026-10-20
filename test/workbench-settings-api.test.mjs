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

test("settings API persists external sources and reindexes imported workspaces", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-api-"));
  const parent = path.join(root, "managed");
  const external = path.join(root, "external");
  const repo = path.join(external, "repo-web");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(parent);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(
    path.join(external, "existing.code-workspace"),
    JSON.stringify({
      folders: [{ name: "repo-web", path: "repo-web" }],
      settings: { "codeWorkspace.description": "Existing workspace" },
    }),
  );
  const app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });

  const save = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: {
      parentFolder: parent,
      catalogFile: path.join(parent, "repos.yaml"),
      workspaceSources: [external],
      tools: { vscode: "code", cursor: "cursor", claude: "claude", codex: "codex" },
    },
  });
  assert.equal(save.statusCode, 200, save.body);
  assert.equal(save.json().restartRequired, false);

  const workspaces = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].slug, "existing");
  assert.equal(workspaces[0].repositories[0].folderPath, repo);

  const settings = (await app.inject({ method: "GET", url: "/api/settings" })).json();
  assert.deepEqual(settings.workspaceSources, [external]);
  assert.equal(settings.paths.database, path.join(parent, ".workbench", "workbench.sqlite"));
  await app.close();
});

test("settings API rejects relative and missing import paths", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-invalid-"));
  const parent = path.join(root, "managed");
  fs.mkdirSync(parent);
  const app = await buildServer({
    parent,
    projectRoot,
    settingsFile: path.join(root, "settings.json"),
    auth: false,
    watch: false,
  });
  const response = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: { parentFolder: parent, workspaceSources: ["relative/path"], tools: {} },
  });
  assert.equal(response.statusCode, 400);
  await app.close();
});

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
    payload: { alias: "repo-added", path: repositoryPath },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
  assert.equal(fs.existsSync(path.join(parent, "repos.yaml")), false);
  const stored = app.workbench.contexts
    .current()
    .db.prepare("SELECT path FROM repository_catalog WHERE alias = ?")
    .get("repo-added");
  assert.equal(stored.path, repositoryPath);
  assert.equal(
    (await app.inject({ method: "GET", url: "/api/repositories" })).json()[0].path,
    repositoryPath,
  );
  await app.close();
  app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  const listed = await app.inject({ method: "GET", url: "/api/repositories" });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().length, 1);
  assert.equal(listed.json()[0].id, created.json().id);
  assert.equal(listed.json()[0].path, repositoryPath);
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
  assert.equal(missing.statusCode, 400, missing.body);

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
  assert.equal(repository.path, oldPath);

  const updated = await app.inject({
    method: "PATCH",
    url: `/api/repositories/${repository.id}`,
    payload: { path: newPath, subpath: "packages/api" },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
  const stored = app.workbench.contexts
    .current()
    .db.prepare("SELECT path, subpath FROM repository_catalog WHERE alias = ?")
    .get("repo-existing");
  assert.deepEqual(stored, { path: newPath, subpath: "packages/api" });
  assert.equal(fs.existsSync(path.join(parent, "repos.yaml")), false);
  const reindexed = (await app.inject({ method: "GET", url: "/api/repositories" })).json()[0];
  assert.equal(reindexed.path, newPath);
  assert.equal(reindexed.subpath, "packages/api");
  await app.close();
  app = await buildServer({ parent, projectRoot, settingsFile, auth: false, watch: false });
  const listed = await app.inject({ method: "GET", url: "/api/repositories" });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().length, 1);
  assert.equal(listed.json()[0].id, repository.id);
  assert.equal(listed.json()[0].path, newPath);
  assert.equal(listed.json()[0].subpath, "packages/api");
  assert.equal(fs.readFileSync(customCatalog, "utf8"), legacyCatalog);
});

test("settings hot-switches between isolated workbench roots and restores the first root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-switch-"));
  const rootA = path.join(root, "workbench-a");
  const rootB = path.join(root, "workbench-b");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
  });

  const createdA = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: { key: "REQ-A", title: "Only in A", acceptanceItems: [], repositories: [] },
  });
  assert.equal(createdA.statusCode, 201, createdA.body);

  const initialSettings = (await app.inject({ method: "GET", url: "/api/settings" })).json();
  const toB = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(rootB, initialSettings.catalogFile),
  });
  assert.equal(toB.statusCode, 200, toB.body);
  assert.equal(toB.json().activeParent, rootB);
  assert.equal(toB.json().catalogFile, path.join(rootB, "repos.yaml"));
  assert.equal(toB.json().restartRequired, false);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/requirements" })).json(), []);

  const createdB = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: { key: "REQ-B", title: "Only in B", acceptanceItems: [], repositories: [] },
  });
  assert.equal(createdB.statusCode, 201, createdB.body);

  const backToA = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(rootA, toB.json().catalogFile),
  });
  assert.equal(backToA.statusCode, 200, backToA.body);
  assert.equal(backToA.json().activeParent, rootA);
  assert.equal(backToA.json().catalogFile, path.join(rootA, "repos.yaml"));
  assert.equal(backToA.json().restartRequired, false);
  assert.deepEqual(
    (await app.inject({ method: "GET", url: "/api/requirements" })).json().map((item) => item.key),
    ["REQ-A"],
  );
  await app.close();
});

test("a failed root switch preserves the active context, saved settings, and write availability", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-switch-failure-"));
  const rootA = path.join(root, "workbench-a");
  const brokenRoot = path.join(root, "broken-workbench");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(rootA);
  fs.mkdirSync(brokenRoot);
  fs.writeFileSync(path.join(brokenRoot, ".workbench"), "blocks context directory creation");
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
  });

  const baseline = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(rootA),
  });
  assert.equal(baseline.statusCode, 200, baseline.body);
  const savedBefore = fs.readFileSync(settingsFile, "utf8");

  const created = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: {
      key: "REQ-STABLE",
      title: "Survives failed switch",
      acceptanceItems: [],
      repositories: [],
    },
  });
  assert.equal(created.statusCode, 201, created.body);

  const failed = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(brokenRoot, path.join(rootA, "repos.yaml")),
  });
  assert.equal(failed.statusCode, 500, failed.body);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), savedBefore);
  assert.equal((await app.inject({ method: "GET", url: "/api/health" })).json().parent, rootA);
  assert.deepEqual(
    (await app.inject({ method: "GET", url: "/api/requirements" })).json().map((item) => item.key),
    ["REQ-STABLE"],
  );

  const writeAfterFailure = await app.inject({
    method: "POST",
    url: "/api/requirements",
    payload: {
      key: "REQ-STILL-WRITABLE",
      title: "Old queue resumed",
      acceptanceItems: [],
      repositories: [],
    },
  });
  assert.equal(writeAfterFailure.statusCode, 201, writeAfterFailure.body);
  await app.close();
});

test("health, settings, custom catalog, and directory picker use the active context", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-dynamic-"));
  const rootA = path.join(root, "workbench-a");
  const rootB = path.join(root, "workbench-b");
  const customCatalog = path.join(root, "custom-repos.yaml");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  fs.writeFileSync(customCatalog, `parent: "${rootB}"\nbase: main\nrepos: {}\n`);
  fs.writeFileSync(
    settingsFile,
    `${JSON.stringify(settingsPayload(rootB, customCatalog), null, 2)}\n`,
  );
  let pickerInitialPath;
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
    pickDirectory: async (initialPath) => {
      pickerInitialPath = initialPath;
      return null;
    },
  });

  assert.equal((await app.inject({ method: "GET", url: "/api/health" })).json().parent, rootB);
  const settings = (await app.inject({ method: "GET", url: "/api/settings" })).json();
  assert.equal(settings.activeParent, rootB);
  assert.equal(settings.restartRequired, false);
  assert.equal(settings.catalogFile, customCatalog);
  assert.equal(settings.paths.database, path.join(rootB, ".workbench", "workbench.sqlite"));

  const picker = await app.inject({
    method: "POST",
    url: "/api/dialogs/select-directory",
    payload: {},
  });
  assert.equal(picker.statusCode, 204, picker.body);
  assert.equal(pickerInitialPath, rootB);

  const switched = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(rootA, customCatalog),
  });
  assert.equal(switched.statusCode, 200, switched.body);
  assert.equal(switched.json().activeParent, rootA);
  assert.equal(switched.json().catalogFile, customCatalog);
  await app.close();
});

test("a caller-supplied switch-start callback cannot interrupt a root switch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-switch-observer-"));
  const rootA = path.join(root, "workbench-a");
  const rootB = path.join(root, "workbench-b");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
    onSwitchStart: () => {
      throw new Error("test-only observer must not run in production");
    },
  });

  try {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: settingsPayload(rootB, path.join(rootA, "repos.yaml")),
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().activeParent, rootB);
  } finally {
    await app.close();
  }
});

test("write routes return a structured conflict while the workbench is switching", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-settings-switch-conflict-"));
  const rootA = path.join(root, "workbench-a");
  const rootB = path.join(root, "workbench-b");
  const settingsFile = path.join(root, "settings.json");
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  let markSwitchStarted;
  const switchStarted = new Promise((resolve) => {
    markSwitchStarted = resolve;
  });
  const app = await buildServer({
    parent: rootA,
    projectRoot,
    settingsFile,
    auth: false,
    watch: false,
  });
  const contexts = app.workbench.contexts;
  const switchTo = contexts.switchTo.bind(contexts);
  contexts.switchTo = (...args) => {
    const switching = switchTo(...args);
    markSwitchStarted();
    return switching;
  };

  let releaseJob;
  const blocked = new Promise((resolve) => {
    releaseJob = resolve;
  });
  app.workbench.contexts.current().queue.create("test.block-switch", {}, async () => blocked);
  const switching = app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: settingsPayload(rootB, path.join(rootA, "repos.yaml")),
  });
  const observedSwitchStart = await Promise.race([
    switchStarted.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 500)),
  ]);
  let competingWrite;
  if (observedSwitchStart) {
    competingWrite = await app.inject({
      method: "POST",
      url: "/api/requirements",
      payload: { key: "REQ-BLOCKED", title: "Must wait", acceptanceItems: [], repositories: [] },
    });
  }
  releaseJob();
  const switched = await switching;

  try {
    assert.equal(observedSwitchStart, true, "switch-start hook was not called");
    assert.equal(competingWrite.statusCode, 409, competingWrite.body);
    assert.deepEqual(competingWrite.json(), {
      code: "WORKBENCH_SWITCHING",
      error: "工作台正在切换，请稍后重试",
    });
    assert.equal(switched.statusCode, 200, switched.body);
  } finally {
    await app.close();
  }
});
