import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildServer } from "./helpers/server.mjs";
import {
  isForeignAbsolutePath,
  localWorkspaceMounted,
  resolvePortablePath,
} from "../packages/runtime/src/index.ts";

const foreignWorkspace =
  process.platform === "win32"
    ? "/Users/jason/Documents/code-workspace/cw-goods-notify-wms-v2/cw-goods-notify-wms-v2.code-workspace"
    : "C:\\Users\\jason\\Documents\\code-workspace\\cw-goods-notify-wms-v2\\cw-goods-notify-wms-v2.code-workspace";
const foreignRepository =
  process.platform === "win32"
    ? "/Users/jason/Documents/bgkj/DIEP/ms-dayhandle"
    : "C:\\Users\\jason\\Documents\\bgkj\\DIEP\\ms-dayhandle";

test("absolute paths from another operating system are not rewritten or treated as mounted", () => {
  assert.equal(isForeignAbsolutePath(foreignWorkspace), true);
  assert.equal(resolvePortablePath(foreignWorkspace), foreignWorkspace);
  assert.equal(localWorkspaceMounted(foreignWorkspace), false);
  const native = path.join(os.tmpdir(), "cwm-platform-" + Date.now(), "cw-demo.code-workspace");
  assert.equal(isForeignAbsolutePath(native), false);
  assert.equal(localWorkspaceMounted(native), false);
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.writeFileSync(native, "{}");
  try {
    assert.equal(localWorkspaceMounted(native), true);
    assert.equal(resolvePortablePath(native), path.resolve(native));
  } finally {
    fs.rmSync(path.dirname(native), { recursive: true, force: true });
  }
});

test("a local workspace missing on this platform is presented as virtual and kept across indexing", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-platform-server-"));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const db = app.workbench.contexts.current().db;
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, snapshot_json, updated_at, kind) VALUES (?, ?, ?, ?, ?, '{}', ?, 'local')",
    ).run(
      "foreign-local",
      "goods-notify-wms-v2",
      foreignWorkspace,
      "商品推送wms收尾",
      Date.now(),
      now,
    );
    app.workbench.contexts.current().reindex();
    const listed = (await app.inject({ method: "GET", url: "/api/workspaces" })).json();
    const workspace = listed.find((item) => item.id === "foreign-local");
    assert.equal(workspace.kind, "virtual");
    assert.equal(workspace.filePath, "");
    assert.equal(
      db.prepare("SELECT kind, workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .kind,
      "local",
    );
    assert.equal(
      db.prepare("SELECT workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .workspace_file,
      foreignWorkspace,
    );
    const launch = await app.inject({
      method: "POST",
      url: "/api/launches",
      payload: { workspaceId: "foreign-local", ide: "cursor", agent: "none" },
    });
    assert.equal(launch.statusCode, 409);
    assert.equal(launch.json().code, "VIRTUAL_WORKSPACE");

    db.prepare(
      "INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)",
    ).run("req-foreign", "#90001", "跨平台加载", now, now);
    db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(
      "req-foreign",
      "foreign-local",
    );
    db.prepare(
      "INSERT INTO repositories(id, alias, canonical_path, subpath, source_hash, updated_at) VALUES (?, ?, ?, '', ?, ?)",
    ).run("repo-foreign", "ms-dayhandle", foreignRepository, "import", now);
    const materialize = await app.inject({
      method: "POST",
      url: "/api/requirements/req-foreign/workspace",
      payload: {
        materialize: true,
        sourceWorkspaceId: "foreign-local",
        slug: "requirement-90001",
        repositories: [{ repositoryId: "repo-foreign", branch: "main", mode: "worktree" }],
      },
    });
    assert.equal(materialize.statusCode, 400, materialize.body);
    assert.match(materialize.json().error, /远程地址/);
    assert.equal(
      db.prepare("SELECT workspace_file FROM workspaces WHERE id = ?").get("foreign-local")
        .workspace_file,
      foreignWorkspace,
    );
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
