import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "./helpers/server.mjs";
import { attachAssistant } from "./helpers/assistant.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cwm-delete-")));
  const source = path.join(parent, "source");
  fs.mkdirSync(source);
  git(source, "init");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(source, "tracked"), "safe");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
  git(parent, "clone", "--bare", source, path.join(parent, "remote.git"));
  git(source, "remote", "add", "origin", path.join(parent, "remote.git"));
  git(source, "fetch", "origin");
  const root = path.join(parent, "cw-demo");
  fs.mkdirSync(root);
  const mount = path.join(root, "repo");
  git(source, "worktree", "add", "-b", "demo", mount);
  const file = path.join(root, "cw-demo.code-workspace");
  fs.writeFileSync(
    file,
    JSON.stringify({
      folders: [
        { name: "repo", path: "./repo" },
        { name: "external", path: source },
      ],
      settings: {
        "codeWorkspace.name": "demo",
        "codeWorkspace.repos": [
          { alias: "repo", from_mode: "worktree" },
          { alias: "external", from_mode: "checkout" },
        ],
      },
    }),
  );
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const assistant = await attachAssistant(app, parent);
  t.after(async () => {
    await assistant.app.close();
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  const row = (await app.inject("/api/workspaces")).json()[0];
  return {
    app,
    assistant,
    parent,
    root,
    mount,
    source,
    row,
    remove: (confirmation = "demo") =>
      assistant.local("DELETE", "/workspaces/" + row.id, { confirmation }),
  };
}
test("deletes disk workspace, deregisters worktree, preserves branch, external repository and requirement", async (t) => {
  const f = await fixture(t);
  const db = f.app.workbench.contexts.current().db;
  db.prepare(
    "INSERT INTO requirements(id,key,title,created_at,updated_at) VALUES ('req','REQ','keep','now','now')",
  ).run();
  db.prepare("UPDATE workspaces SET requirement_id='req' WHERE id=?").run(f.row.id);
  const result = await f.remove();
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(fs.existsSync(f.root), false);
  assert.equal(fs.existsSync(f.source), true);
  assert.ok(git(f.source, "branch", "--list", "demo"));
  assert.ok(!git(f.source, "worktree", "list").includes(f.mount));
  assert.ok(db.prepare("SELECT id FROM requirements WHERE id='req'").get());
  assert.equal((await f.app.inject("/api/workspaces")).json().length, 1); // Shared definition survives removal from one device.
});
for (const kind of ["modified", "untracked", "unpushed", "unexpected-root-file"])
  test("warns before deleting " + kind, async (t) => {
    const f = await fixture(t);
    if (kind === "modified") fs.writeFileSync(path.join(f.mount, "tracked"), "changed");
    if (kind === "untracked") fs.writeFileSync(path.join(f.mount, "new"), "keep");
    if (kind === "unexpected-root-file") fs.writeFileSync(path.join(f.root, "notes"), "keep");
    if (kind === "unpushed") {
      fs.writeFileSync(path.join(f.mount, "tracked"), "new");
      git(f.mount, "commit", "-am", "local");
    }
    const result = await f.remove();
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().requiresConfirmation, true);
    assert.ok(fs.existsSync(f.mount));
    const confirmed = await f.assistant.local("DELETE", "/workspaces/" + f.row.id, {
      confirmation: "demo",
      discardChanges: true,
    });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(fs.existsSync(f.root), false);
  });
test("allows confirmed deletion of clone with local commits and stash while preserving Git backup", async (t) => {
  const f = await fixture(t);
  git(f.source, "worktree", "remove", f.mount);
  git(f.parent, "clone", path.join(f.parent, "remote.git"), f.mount);
  git(f.mount, "config", "user.name", "Test");
  git(f.mount, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(f.mount, "tracked"), "local commit");
  git(f.mount, "commit", "-am", "local");
  const commit = git(f.mount, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.mount, "tracked"), "stash");
  git(f.mount, "stash", "push");
  const first = (await f.remove()).json();
  assert.equal(first.requiresConfirmation, true);
  assert.equal(first.warnings.length, 2);
  const result = await f.assistant.local("DELETE", "/workspaces/" + f.row.id, {
    confirmation: "demo",
    discardChanges: true,
  });
  assert.equal(result.statusCode, 200, result.body);
  const base = path.join(f.assistant.store.directory, "deleted-workspace-git", f.row.id);
  const backup = path.join(base, fs.readdirSync(base)[0], "repo");
  assert.equal(git(f.parent, "--git-dir=" + backup, "rev-parse", "HEAD"), commit);
  assert.ok(git(f.parent, "--git-dir=" + backup, "stash", "list"));
});
test("requires exact name confirmation", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.remove("wrong")).statusCode, 400);
  assert.ok(fs.existsSync(f.root));
});
test("allows Finder metadata at the workspace root and in a repository", async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, ".DS_Store"), "Finder metadata");
  fs.writeFileSync(path.join(f.mount, ".DS_Store"), "Finder metadata");
  const response = await f.remove();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(fs.existsSync(f.root), false);
});
test("does not treat directories named .DS_Store as disposable metadata", async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.root, ".DS_Store"));
  fs.writeFileSync(path.join(f.root, ".DS_Store", "notes"), "keep");
  assert.equal((await f.remove()).statusCode, 409);
  assert.ok(fs.existsSync(path.join(f.root, ".DS_Store", "notes")));
});
test("blocks ignored files and leaves every repository untouched", async (t) => {
  const f = await fixture(t);
  git(f.mount, "config", "core.excludesFile", path.join(f.parent, "ignore"));
  fs.writeFileSync(path.join(f.parent, "ignore"), "secret\n");
  fs.writeFileSync(path.join(f.mount, "secret"), "keep");
  assert.equal((await f.remove()).json().requiresConfirmation, true);
  assert.ok(fs.existsSync(path.join(f.mount, "secret")));
});
test("warns without mutation then deletes dirty worktree after explicit acknowledgement", async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.mount, "tracked"), "discard me");
  fs.writeFileSync(path.join(f.mount, "notes"), "discard me too");
  const first = await f.remove();
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().requiresConfirmation, true);
  assert.ok(first.json().warnings.length);
  assert.ok(fs.existsSync(path.join(f.mount, "notes")));
  const result = await f.assistant.local("DELETE", "/workspaces/" + f.row.id, {
    confirmation: "demo",
    discardChanges: true,
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().deleted, true);
  assert.equal(fs.existsSync(f.root), false);
  assert.ok(git(f.source, "branch", "--list", "demo"));
});
test("shared repository branches and stashes do not block worktree deletion and remain intact", async (t) => {
  const f = await fixture(t);
  git(f.source, "switch", "-c", "other-work");
  fs.writeFileSync(path.join(f.source, "tracked"), "other branch");
  git(f.source, "commit", "-am", "unpublished other work");
  fs.writeFileSync(path.join(f.source, "tracked"), "stashed work");
  git(f.source, "stash", "push", "-m", "preserve");
  fs.writeFileSync(path.join(f.mount, "tracked"), "workspace edits");
  assert.equal((await f.remove()).json().requiresConfirmation, true);
  const response = await f.assistant.local("DELETE", "/workspaces/" + f.row.id, {
    confirmation: "demo",
    discardChanges: true,
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().deleted, true);
  assert.ok(git(f.source, "branch", "--list", "other-work"));
  assert.match(git(f.source, "stash", "list"), /preserve/);
});
test("refuses shared mounts and symlink workspace roots", async (t) => {
  const f = await fixture(t);
  const other = path.join(f.parent, "cw-other");
  fs.mkdirSync(other);
  fs.writeFileSync(
    path.join(other, "cw-other.code-workspace"),
    JSON.stringify({
      folders: [{ name: "repo", path: f.mount }],
      settings: { "codeWorkspace.repos": [{ alias: "repo" }] },
    }),
  );
  const originalMount = Object.values(f.assistant.store.state.mounts)[0];
  const sharedKey = originalMount.workbenchId + ":" + originalMount.userId + ":other";
  f.assistant.store.state.mounts[sharedKey] = {
    ...originalMount,
    workspaceId: "other",
    directory: other,
    workspaceFile: path.join(other, "cw-other.code-workspace"),
  };
  assert.equal((await f.remove()).statusCode, 409);
  delete f.assistant.store.state.mounts[sharedKey];
  fs.rmSync(other, { recursive: true });
  await f.app.inject("/api/workspaces");
  const moved = path.join(f.parent, "saved");
  fs.renameSync(f.root, moved);
  fs.symlinkSync(moved, f.root);
  assert.equal((await f.remove()).statusCode, 409);
  assert.ok(fs.existsSync(moved));
});
test("independent clone working files are deleted with branch history backed up", async (t) => {
  const f = await fixture(t);
  git(f.source, "worktree", "remove", f.mount);
  git(f.parent, "clone", path.join(f.parent, "remote.git"), f.mount);
  const result = await f.remove();
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(fs.existsSync(f.root), false);
  const base = path.join(f.assistant.store.directory, "deleted-workspace-git", f.row.id);
  const backup = path.join(base, fs.readdirSync(base)[0], "repo");
  assert.ok(git(f.parent, "--git-dir=" + backup, "rev-parse", "HEAD"));
});
