import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";

import { removeLocalWorkspace } from "../../client/runtime/workspaces/delete.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/** A parent directory holding one managed workspace with a single cloned repository. */
function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cwm-sibling-mount-")));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const source = path.join(parent, "source");
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(source, "tracked"), "initial\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");

  const root = path.join(parent, "cw-demo");
  fs.mkdirSync(root);
  const repo = path.join(root, "demo");
  git(parent, "clone", source, repo);
  git(repo, "checkout", "-b", "feature/test");
  const file = path.join(root, "cw-demo.code-workspace");
  fs.writeFileSync(
    file,
    JSON.stringify({
      folders: [{ name: "demo", path: "./demo" }],
      settings: { "codeWorkspace.name": "demo" },
    }),
  );
  return { parent, root, file, repo };
}

const remove = (f, otherMounts) =>
  removeLocalWorkspace({
    id: "workspace-under-test",
    parentDirectory: f.parent,
    workspaceFile: f.file,
    backupDirectory: path.join(f.parent, "backups"),
    mounts: [{ folder_path: f.repo }],
    otherMounts,
    discardChanges: true,
  });

test("a second account's copy of the same workspace names itself as the blocker", (t) => {
  const f = fixture(t);
  assert.throws(
    () => remove(f, [{ folder_path: f.repo, workspaceId: "workspace-under-test" }]),
    /同一 Workspace 在其他账号下的本机副本/,
  );
  assert.equal(fs.existsSync(f.root), true, "the shared directory is never removed");
});

test("a different workspace mounted in the same directory keeps the generic message", (t) => {
  const f = fixture(t);
  assert.throws(
    () => remove(f, [{ folder_path: f.repo, workspaceId: "another-workspace" }]),
    /目录仍被其他 Workspace 挂载/,
  );
  assert.equal(fs.existsSync(f.root), true);
});

test("a mount that only names a different workspace still blocks with the generic message", (t) => {
  const f = fixture(t);
  assert.throws(
    () =>
      remove(f, [
        { folder_path: f.repo, workspaceId: "workspace-under-test" },
        { folder_path: f.root, workspaceId: "another-workspace" },
      ]),
    /目录仍被其他 Workspace 挂载/,
  );
});

test("清理前识别 Workspace 内的目录链接，拒绝删除链接指向的外部仓库", (t) => {
  const f = fixture(t);
  const link = path.join(f.root, "linked");
  const source = path.join(f.parent, "source");
  fs.symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => remove({ ...f, repo: link }, []), /符号链接挂载/);
  assert.ok(fs.existsSync(path.join(source, "tracked")));
  assert.ok(fs.existsSync(f.repo));
});

test("no sibling mount lets the workspace be removed", (t) => {
  const f = fixture(t);
  assert.deepEqual(remove(f, []), { deleted: true });
  assert.equal(fs.existsSync(f.root), false);
});

test("workspace containing .cwm directory and extra loose files is deleted directly without extra-file validation", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, ".cwm", "dispatches"), { recursive: true });
  fs.writeFileSync(path.join(f.root, ".cwm", "dispatches", "brief.md"), "# brief\n");
  fs.mkdirSync(path.join(f.root, "custom-notes"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "custom-notes", "draft.txt"), "note\n");
  fs.writeFileSync(path.join(f.root, "README.local.md"), "loose\n");

  const result = removeLocalWorkspace({
    id: "workspace-under-test",
    parentDirectory: f.parent,
    workspaceFile: f.file,
    backupDirectory: path.join(f.parent, "backups"),
    mounts: [{ folder_path: f.repo }],
    otherMounts: [],
    discardChanges: false,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(fs.existsSync(f.root), false);
});
