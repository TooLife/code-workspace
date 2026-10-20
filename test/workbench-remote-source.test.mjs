import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "./helpers/server.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("workspace create clones a repository that only has a remote address", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-remote-source-"));
  const source = path.join(parent, "origin");
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.email", "test@example.com");
  git(source, "config", "user.name", "Test");
  fs.writeFileSync(path.join(source, "README"), "remote\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/repositories",
      payload: { alias: "erp-report-ms", remoteUrl: "https://example.com/erp-report-ms.git" },
    });
    assert.equal(created.statusCode, 201, created.body);
    const repo = created.json();
    app.workbench.contexts
      .forWrite()
      .db.prepare("UPDATE repositories SET canonical_path = '', remote_url = ? WHERE id = ?")
      .run(source, repo.id);
    const rejected = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      payload: {
        slug: "no-source",
        repositories: [{ repositoryId: "missing-repo", branch: "main", mode: "checkout" }],
      },
    });
    assert.equal(rejected.statusCode, 400);
    const started = await app.inject({
      method: "POST",
      url: "/api/workspaces",
      payload: {
        slug: "from-remote",
        repositories: [{ repositoryId: repo.id, branch: "main", mode: "checkout" }],
      },
    });
    assert.equal(started.statusCode, 202, started.body);
    let job;
    for (let index = 0; index < 50; index += 1) {
      job = (await app.inject({ method: "GET", url: "/api/jobs/" + started.json().jobId })).json();
      if (job.state === "succeeded" || job.state === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.state, "succeeded", JSON.stringify(job));
    assert.equal(
      git(path.join(parent, "cw-from-remote", "erp-report-ms"), "rev-parse", "HEAD"),
      git(source, "rev-parse", "HEAD"),
    );
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("editing a workspace creates a remote-only worktree from a bare remote branch and rejects missing From", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-remote-edit-"));
  const source = path.join(parent, "origin"),
    directory = path.join(parent, "cw-existing");
  fs.mkdirSync(source);
  fs.mkdirSync(directory);
  git(source, "init", "-b", "main");
  git(source, "config", "user.email", "test@example.com");
  git(source, "config", "user.name", "Test");
  fs.writeFileSync(path.join(source, "README"), "main\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "main");
  git(source, "checkout", "-b", "production");
  fs.writeFileSync(path.join(source, "README"), "production\n");
  git(source, "commit", "-am", "production");
  const expected = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "main");
  const file = path.join(directory, "existing.code-workspace");
  fs.writeFileSync(file, JSON.stringify({ folders: [], settings: { "custom.setting": true } }));
  const app = await buildServer({
    parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(parent, "settings.json"),
    auth: false,
    watch: false,
  });
  try {
    const repo = (
      await app.inject({
        method: "POST",
        url: "/api/repositories",
        payload: { alias: "erp-rocketmq-base", remoteUrl: "https://example.com/remote.git" },
      })
    ).json();
    app.workbench.contexts
      .forWrite()
      .db.prepare("UPDATE repositories SET remote_url=? WHERE id=?")
      .run(source, repo.id);
    const id = (await app.inject({ url: "/api/workspaces" })).json()[0].id;
    async function update(fromRef, branch) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/workspaces/${id}/repositories`,
        payload: {
          repositories: [
            { repositoryId: repo.id, branch, branchAction: "create", mode: "worktree", fromRef },
          ],
        },
      });
      assert.equal(response.statusCode, 202, response.body);
      for (let index = 0; index < 100; index++) {
        const job = (await app.inject({ url: "/api/jobs/" + response.json().jobId })).json();
        if (["succeeded", "failed"].includes(job.state)) return job;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("job timeout");
    }
    const missing = await update("does-not-exist", "wrong-base");
    assert.equal(missing.state, "failed");
    assert.match(missing.error, /From Branch「does-not-exist」不存在/);
    assert.equal(fs.existsSync(path.join(directory, "erp-rocketmq-base")), false);
    const created = await update("production", "tzj_prod_goods_notify_wms_v2");
    assert.equal(created.state, "succeeded", JSON.stringify(created));
    const mount = path.join(directory, "erp-rocketmq-base");
    assert.equal(git(mount, "branch", "--show-current"), "tzj_prod_goods_notify_wms_v2");
    assert.equal(git(mount, "rev-parse", "HEAD"), expected);
    assert.equal(fs.statSync(path.join(mount, ".git")).isFile(), true);
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(config.settings["custom.setting"], true);
    assert.equal(config.settings["codeWorkspace.repos"][0].from_branch, "origin/production");
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
