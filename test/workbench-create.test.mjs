import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWorkspace } from "../packages/runtime/src/workspaces/create.ts";
import { buildServer } from "./helpers/server.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-create-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  // These characters used to collide with the Shell SPEC encoding.
  const source = path.join(parent, "源 repo @%=");
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.email", "test@example.com");
  git(source, "config", "user.name", "Test");
  fs.mkdirSync(path.join(source, "子目录 with spaces"));
  fs.writeFileSync(path.join(source, "子目录 with spaces", "README"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
  git(source, "checkout", "-b", "feature/x");
  fs.writeFileSync(path.join(source, "子目录 with spaces", "README"), "feature\n");
  git(source, "commit", "-am", "feature");
  git(source, "checkout", "main");
  const repo = { alias: "demo", sourcePath: source, branch: "feature/x", mode: "worktree" };
  const create = (slug, overrides = {}, options = {}) =>
    createWorkspace({ parent, slug, repositories: [{ ...repo, ...overrides }], ...options });
  return { parent, source, repo, create };
}

test("creates from explicit From and returns structured data and logs with valid JSON metadata", async (t) => {
  const { parent, source, repo } = fixture(t);
  const logs = [];
  const description = '说明 "quoted"\nline\t\\';
  const result = await createWorkspace(
    {
      parent,
      slug: "new",
      description,
      repositories: [
        { ...repo, branch: "feature/new", fromBranch: "main", subpath: "子目录 with spaces" },
      ],
    },
    (line) => logs.push(line),
  );
  assert.deepEqual(result, {
    slug: "new",
    path: path.join(parent, "cw-new"),
    workspace: path.join(parent, "cw-new/cw-new.code-workspace"),
    opened: 0,
  });
  const doc = JSON.parse(fs.readFileSync(result.workspace, "utf8"));
  assert.equal(doc.settings["codeWorkspace.description"], description);
  assert.deepEqual(doc.folders, [{ name: "demo", path: "demo/子目录 with spaces" }]);
  assert.deepEqual(doc.settings["codeWorkspace.repos"], [
    { alias: "demo", branch: "feature/new", from_branch: "main", from_mode: "worktree" },
  ]);
  assert.equal(
    git(path.join(result.path, "demo"), "rev-parse", "HEAD"),
    git(source, "rev-parse", "main"),
  );
  assert.ok(logs.length);
  assert.equal(git(source, "branch", "--show-current"), "main");
});

test("worktree occupancy fails without fallback branches or a second directory", async (t) => {
  const { parent, source, create } = fixture(t);
  await create("first");
  await assert.rejects(create("second"), /已在其他 worktree 检出/);
  assert.equal(fs.existsSync(path.join(parent, "cw-second/demo")), false);
  assert.equal(git(source, "branch", "--list", "req/*"), "");
});

test("independent Checkout may use a branch occupied in another worktree and fall back to From", async (t) => {
  const { source, create } = fixture(t);
  const first = await create("first");
  const result = await create("clone", { mode: "checkout", branch: "", fromBranch: "feature/x" });
  const dest = path.join(result.path, "demo");
  assert.equal(git(dest, "branch", "--show-current"), "feature/x");
  assert.notEqual(
    git(dest, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    git(source, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  );
  assert.equal(git(path.join(first.path, "demo"), "branch", "--show-current"), "feature/x");
  assert.equal(
    JSON.parse(fs.readFileSync(result.workspace)).settings["codeWorkspace.repos"][0].from_mode,
    "checkout",
  );
});

test("Checkout creates a new branch from From and reuses only clean clones for switching", async (t) => {
  const { source, create } = fixture(t);
  const result = await create("clone", {
    mode: "checkout",
    branch: "new-branch",
    fromBranch: "feature/x",
  });
  const dest = path.join(result.path, "demo");
  assert.equal(git(dest, "rev-parse", "HEAD"), git(source, "rev-parse", "feature/x"));
  await create("clone", { mode: "checkout", branch: "main" });
  fs.writeFileSync(path.join(dest, "untracked"), "keep");
  await assert.rejects(create("clone", { mode: "checkout", branch: "feature/x" }), /未提交改动/);
  assert.equal(git(dest, "branch", "--show-current"), "main");
  assert.equal(fs.readFileSync(path.join(dest, "untracked"), "utf8"), "keep");
});

test("refuses in-place mode changes in either direction", async (t) => {
  const { create } = fixture(t);
  await create("worktree");
  await assert.rejects(create("worktree", { mode: "checkout" }), /linked worktree/);
  await create("clone", { mode: "checkout" });
  await assert.rejects(create("clone"), /独立 clone/);
});

test("supports detached HEAD and source paths pointing to linked worktrees", async (t) => {
  const { parent, source, create } = fixture(t);
  git(source, "checkout", "--detach");
  const detached = await create("detached", { branch: "" });
  assert.equal(git(path.join(detached.path, "demo"), "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  const linked = path.join(parent, "linked");
  git(source, "worktree", "add", linked, "feature/x");
  const result = await create("linked-source", {
    sourcePath: linked,
    branch: "feature/new",
    fromBranch: "feature/x",
  });
  assert.equal(
    git(path.join(result.path, "demo"), "rev-parse", "HEAD"),
    git(linked, "rev-parse", "HEAD"),
  );
});

test("custom directory and output support edit additions and preserve the existing workspace", async (t) => {
  const { parent, create } = fixture(t);
  const directory = path.join(parent, "imported workspace");
  fs.mkdirSync(directory);
  const existing = path.join(directory, "project.code-workspace");
  fs.writeFileSync(existing, '{"folders":[]}');
  const generated = path.join(directory, ".edit.json");
  await create("edit-123", {}, { workspaceDirectory: directory, outputWorkspace: generated });
  assert.equal(fs.readFileSync(existing, "utf8"), '{"folders":[]}');
  assert.deepEqual(JSON.parse(fs.readFileSync(generated)).folders, [
    { name: "demo", path: "demo" },
  ]);
  const conversion = path.join(directory, ".workbench-mounts", "conversion");
  await create(
    "convert-123",
    { mode: "checkout" },
    { workspaceDirectory: conversion, outputWorkspace: generated },
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(generated)).folders, [
    { name: "demo", path: "demo" },
  ]);
  assert.equal(git(path.join(conversion, "demo"), "branch", "--show-current"), "feature/x");
});

test("validates all selections before changing files and rejects unsafe paths and refs", async (t) => {
  const { parent, repo, create } = fixture(t);
  for (const override of [
    { alias: ".." },
    { alias: ".git" },
    { subpath: "../outside" },
    { subpath: "/absolute" },
    { branch: "--detach" },
    { branch: "@{-1}" },
    { fromBranch: "--help" },
    { branch: "", mode: "checkout", fromBranch: "@{-1}" },
    { sourcePath: "" },
    { sourcePath: path.join(parent, "absent") },
  ]) {
    await assert.rejects(create("invalid", override));
    assert.equal(fs.existsSync(path.join(parent, "cw-invalid")), false);
  }
  await assert.rejects(
    createWorkspace({ parent, slug: "duplicate", repositories: [repo, repo] }),
    /重复/,
  );
  await assert.rejects(
    createWorkspace({
      parent,
      slug: "invalid",
      repositories: [repo, { ...repo, alias: "bad", sourcePath: path.join(parent, "missing") }],
    }),
  );
  assert.equal(fs.existsSync(path.join(parent, "cw-invalid")), false);
});

test("runtime failure preserves prior mounts and workspace file instead of publishing partial JSON", async (t) => {
  const { parent, repo } = fixture(t);
  const directory = path.join(parent, "cw-partial");
  fs.mkdirSync(directory);
  const file = path.join(directory, "cw-partial.code-workspace");
  fs.writeFileSync(file, '{"folders":[]}');
  await assert.rejects(
    createWorkspace({
      parent,
      slug: "partial",
      repositories: [
        repo,
        {
          ...repo,
          alias: "missing-subpath",
          branch: "other",
          fromBranch: "main",
          subpath: "missing",
        },
      ],
    }),
    /SUBPATH/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), '{"folders":[]}');
  assert.equal(git(path.join(directory, "demo"), "branch", "--show-current"), "feature/x");
  assert.equal(fs.existsSync(path.join(directory, "missing-subpath")), true);
});

test(
  "rejects symlink destinations and subpaths escaping the checkout",
  { skip: process.platform === "win32" },
  async (t) => {
    const { parent, source, create } = fixture(t);
    const directory = path.join(parent, "cw-link");
    fs.mkdirSync(directory);
    fs.symlinkSync(source, path.join(directory, "demo"));
    await assert.rejects(create("link"), /符号链接/);
    fs.symlinkSync(parent, path.join(source, "outside"));
    git(source, "add", ".");
    git(source, "commit", "-m", "symlink");
    await assert.rejects(
      create("escape", { mode: "checkout", branch: "main", subpath: "outside" }),
      /SUBPATH/,
    );
  },
);

test("creates a tracking worktree from a remote-only branch", async (t) => {
  const { parent, source, create } = fixture(t);
  const clone = path.join(parent, "remote-source");
  git(parent, "clone", "--single-branch", "--branch", "main", source, clone);
  git(clone, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  const result = await create("remote", { sourcePath: clone });
  const dest = path.join(result.path, "demo");
  assert.equal(git(dest, "branch", "--show-current"), "feature/x");
  assert.equal(git(dest, "rev-parse", "HEAD"), git(source, "rev-parse", "feature/x"));
  assert.equal(git(dest, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/feature/x");
});

test("does not overwrite a workspace document changed during a Git operation", async (t) => {
  const { parent, repo } = fixture(t);
  const directory = path.join(parent, "cw-race");
  fs.mkdirSync(directory);
  const file = path.join(directory, "cw-race.code-workspace");
  fs.writeFileSync(file, "before");
  await assert.rejects(
    createWorkspace({ parent, slug: "race", repositories: [repo] }, () =>
      fs.writeFileSync(file, "external"),
    ),
    /外部修改/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), "external");
  assert.equal(fs.existsSync(path.join(directory, "demo")), true);
});

test("Web API creates, adds repositories and converts mounts through the TypeScript runtime", async (t) => {
  const { parent, source } = fixture(t);
  const second = path.join(parent, "second");
  git(parent, "clone", source, second);
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const request = (method, url, payload) => app.inject({ method, url: "/api" + url, payload });
  try {
    for (const [alias, repoPath] of [
      ["first", source],
      ["second", second],
    ]) {
      const response = await request("POST", "/repositories", { alias, path: repoPath });
      assert.equal(response.statusCode, 201, response.body);
    }
    const repositories = (await request("GET", "/repositories")).json();
    const firstRepo = repositories.find((repo) => repo.alias === "first");
    const secondRepo = repositories.find((repo) => repo.alias === "second");
    const req = (
      await request("POST", "/requirements", { key: "TS-WORKSPACE", title: "TypeScript workspace" })
    ).json();
    const waitForJob = async (response) => {
      assert.equal(response.statusCode, 202, response.body);
      await app.workbench.contexts.current().queue.whenIdle();
      const job = (await request("GET", "/jobs/" + response.json().jobId)).json();
      assert.equal(job.state, "succeeded", JSON.stringify(job));
      return job.result;
    };
    const created = await waitForJob(
      await request("POST", "/requirements/" + req.id + "/workspace", {
        slug: "api-ts",
        repositories: [{ repositoryId: firstRepo.id, branch: "feature/x", mode: "worktree" }],
      }),
    );
    await waitForJob(
      await request("PUT", "/workspaces/" + created.workspaceId + "/repositories", {
        repositories: [
          { repositoryId: firstRepo.id, branch: "feature/x", mode: "worktree" },
          { repositoryId: secondRepo.id, branch: "main", mode: "checkout" },
        ],
      }),
    );
    const before = JSON.parse(fs.readFileSync(created.workspace));
    assert.equal(before.folders.length, 2);
    await waitForJob(
      await request("PUT", "/workspaces/" + created.workspaceId + "/repositories", {
        repositories: [
          { repositoryId: firstRepo.id, branch: "feature/x", mode: "checkout" },
          { repositoryId: secondRepo.id, branch: "main", mode: "checkout" },
        ],
      }),
    );
    const after = JSON.parse(fs.readFileSync(created.workspace));
    const mount = after.folders.find((folder) => folder.name === "first");
    const dest = path.resolve(path.dirname(created.workspace), mount.path);
    assert.equal(git(dest, "branch", "--show-current"), "feature/x");
    assert.notEqual(
      git(dest, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      git(source, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
    assert.equal(fs.existsSync(path.join(created.path, "first")), true);
    assert.equal(
      after.settings["codeWorkspace.repos"].find((repo) => repo.alias === "first").from_mode,
      "checkout",
    );
    assert.deepEqual(app.workbench.contexts.current().db.pragma("foreign_key_check"), []);
  } finally {
    await app.close();
  }
});

test("Web API creates a local workspace without binding a requirement", async (t) => {
  const { parent, source } = fixture(t);
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const request = (method, url, payload) => app.inject({ method, url: "/api" + url, payload });
  try {
    const registered = await request("POST", "/repositories", { alias: "demo", path: source });
    assert.equal(registered.statusCode, 201, registered.body);
    const repository = (await request("GET", "/repositories"))
      .json()
      .find((repo) => repo.alias === "demo");
    const missing = await request("POST", "/workspaces", { slug: "standalone" });
    assert.equal(missing.statusCode, 400, missing.body);
    const created = await request("POST", "/workspaces", {
      slug: "standalone",
      description: "list create",
      repositories: [{ repositoryId: repository.id, branch: "feature/x", mode: "worktree" }],
    });
    assert.equal(created.statusCode, 202, created.body);
    await app.workbench.contexts.current().queue.whenIdle();
    const job = (await request("GET", "/jobs/" + created.json().jobId)).json();
    assert.equal(job.state, "succeeded", JSON.stringify(job));
    assert.ok(job.result.workspaceId);
    const workspace = (await request("GET", "/workspaces/" + job.result.workspaceId)).json();
    assert.equal(workspace.slug, "standalone");
    assert.equal(workspace.requirementId, null);
    assert.equal(workspace.kind, "local");
    assert.equal(workspace.repositories.length, 1);
    assert.equal(fs.existsSync(workspace.filePath), true);
    const duplicate = await request("POST", "/workspaces", {
      slug: "standalone",
      repositories: [{ repositoryId: repository.id, branch: "main", mode: "checkout" }],
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
  } finally {
    await app.close();
  }
});

test("Web API creates multiple workspaces for a requirement without rewriting its repository mapping", async (t) => {
  const { parent, source } = fixture(t);
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  const request = (method, url, payload) => app.inject({ method, url: "/api" + url, payload });
  try {
    const registered = await request("POST", "/repositories", { alias: "demo", path: source });
    assert.equal(registered.statusCode, 201, registered.body);
    const repository = (await request("GET", "/repositories"))
      .json()
      .find((repo) => repo.alias === "demo");
    const requirement = (
      await request("POST", "/requirements", {
        key: "REQ-BIND",
        title: "Keep mapping",
        repositories: [{ repositoryId: repository.id, branch: "main", mode: "worktree" }],
      })
    ).json();
    assert.equal(requirement.repositories[0].branch, "main");
    const missing = await request("POST", "/workspaces", {
      slug: "bound",
      requirementId: "missing-requirement",
      repositories: [{ repositoryId: repository.id, branch: "feature/x", mode: "worktree" }],
    });
    assert.equal(missing.statusCode, 404, missing.body);
    const created = await request("POST", "/workspaces", {
      slug: "bound",
      requirementId: requirement.id,
      repositories: [{ repositoryId: repository.id, branch: "feature/x", mode: "worktree" }],
    });
    assert.equal(created.statusCode, 202, created.body);
    await app.workbench.contexts.current().queue.whenIdle();
    const job = (await request("GET", "/jobs/" + created.json().jobId)).json();
    assert.equal(job.state, "succeeded", JSON.stringify(job));
    const workspace = (await request("GET", "/workspaces/" + job.result.workspaceId)).json();
    assert.equal(workspace.requirementId, requirement.id);
    assert.equal(workspace.repositories[0].branch, "feature/x");
    const still = (await request("GET", "/requirements/" + requirement.id)).json();
    assert.equal(still.workspace.id, workspace.id);
    assert.equal(still.repositories[0].branch, "main");
    const second = await request("POST", "/workspaces", {
      slug: "bound-again",
      requirementId: requirement.id,
      repositories: [{ repositoryId: repository.id, branch: "main", mode: "checkout" }],
    });
    assert.equal(second.statusCode, 202, second.body);
    await app.workbench.contexts.current().queue.whenIdle();
    const secondJob = (await request("GET", "/jobs/" + second.json().jobId)).json();
    assert.equal(secondJob.state, "succeeded", JSON.stringify(secondJob));
    const secondWorkspace = (
      await request("GET", "/workspaces/" + secondJob.result.workspaceId)
    ).json();
    assert.equal(secondWorkspace.requirementId, requirement.id);
    assert.equal(fs.existsSync(secondWorkspace.filePath), true);
    assert.equal(
      git(secondWorkspace.repositories[0].folderPath, "branch", "--show-current"),
      "main",
    );
    const detail = (await request("GET", "/requirements/" + requirement.id)).json();
    assert.deepEqual(
      detail.workspaces.map((item) => item.id).sort(),
      [workspace.id, secondWorkspace.id].sort(),
    );
    assert.deepEqual(detail.repositories, requirement.repositories);
    const duplicate = await request("POST", "/workspaces", {
      slug: "bound-again",
      requirementId: requirement.id,
      repositories: [{ repositoryId: repository.id, branch: "main", mode: "checkout" }],
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
  } finally {
    await app.close();
  }
});
