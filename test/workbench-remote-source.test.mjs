import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildServer } from "../apps/local-server/src/server.ts";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
  const app = await buildServer({ parent, projectRoot: process.cwd(), settingsFile: path.join(parent, "settings.json"), auth: false, watch: false });
  try {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: { alias: "erp-report-ms", remoteUrl: "https://example.com/erp-report-ms.git" } });
    assert.equal(created.statusCode, 201, created.body);
    const repo = created.json();
    app.workbench.contexts.forWrite().db.prepare("UPDATE repositories SET canonical_path = '', remote_url = ? WHERE id = ?").run(source, repo.id);
    const rejected = await app.inject({ method: "POST", url: "/api/workspaces", payload: { slug: "no-source", repositories: [{ repositoryId: "missing-repo", branch: "main", mode: "checkout" }] } });
    assert.equal(rejected.statusCode, 400);
    const started = await app.inject({ method: "POST", url: "/api/workspaces", payload: { slug: "from-remote", repositories: [{ repositoryId: repo.id, branch: "main", mode: "checkout" }] } });
    assert.equal(started.statusCode, 202, started.body);
    let job;
    for (let index = 0; index < 50; index += 1) {
      job = (await app.inject({ method: "GET", url: "/api/jobs/" + started.json().jobId })).json();
      if (job.state === "succeeded" || job.state === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(job.state, "succeeded", JSON.stringify(job));
    assert.equal(git(path.join(parent, "cw-from-remote", "erp-report-ms"), "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
  } finally {
    await app.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
