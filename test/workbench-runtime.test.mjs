import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadCatalog, scanWorkspaces } from "../packages/runtime/src/index.ts";

test("runtime indexes repos.yaml and legacy workspace files without modifying them", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-runtime-"));
  const repoPath = path.join(parent, "source-repo");
  const workspaceDir = path.join(parent, "requirements-legacy");
  fs.mkdirSync(repoPath);
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(
    path.join(parent, "repos.yaml"),
    `parent: "${parent}"\nbase: origin/main\nrepos:\n  repo-core:\n    path: "${repoPath}"\n    subpath: "apps"\n`,
  );
  fs.writeFileSync(
    path.join(workspaceDir, "requirements-legacy.code-workspace"),
    JSON.stringify({
      folders: [{ name: "repo-core", path: repoPath }],
      settings: {
        "codeWorkspace.description": "Legacy workspace",
        "codeWorkspace.repos": [
          {
            alias: "repo-core",
            branch: "feature/legacy",
            from_branch: "origin/main",
            from_mode: "worktree",
          },
        ],
      },
    }),
  );

  const catalog = loadCatalog(parent, "origin/production");
  const workspaces = scanWorkspaces(parent);

  assert.equal(catalog.base, "origin/main");
  assert.deepEqual(catalog.repos[0], {
    alias: "repo-core",
    path: repoPath,
    subpath: "apps",
    lastFormBranch: "",
    lastFromMode: "worktree",
  });
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].slug, "legacy");
  assert.equal(workspaces[0].description, "Legacy workspace");
  assert.deepEqual(workspaces[0].repositories[0], {
    alias: "repo-core",
    branch: "feature/legacy",
    fromBranch: "origin/main",
    fromMode: "worktree",
    folderPath: repoPath,
    pathExists: true,
  });
});
