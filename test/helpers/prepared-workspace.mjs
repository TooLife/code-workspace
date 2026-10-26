import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assistantFixture } from "./full-assistant.mjs";
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export async function prepared(t) {
  const f = await assistantFixture(t);
  const binding = await f.pair();
  const source = path.join(f.directory, "source");
  fs.mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(source, "file.txt"), "original\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "initial");
  const repo = (await f.central("POST", "/repositories", { alias: "demo", remoteUrl: "" })).body;
  await f.local("POST", "/repositories", { repositoryId: repo.id, path: source });
  const payload = {
    slug: "sample",
    repositories: [
      { repositoryId: repo.id, branch: "feature/test", fromRef: "main", mode: "worktree" },
    ],
  };
  const created = await f.central("POST", "/workspaces", payload, {
    "Idempotency-Key": "definition",
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const id = created.body.workspaceId;
  async function execute(operationId = "operation") {
    const intent = await f.central("POST", `/workspaces/${id}/materialization-intents`, {
      requestId: operationId,
      browserId: f.browserId,
      deviceId: f.store.state.identity.id,
      bindingId: binding.bindingId,
    });
    assert.equal(intent.response.status, 200, JSON.stringify(intent.body));
    const started = await f.local("POST", "/jobs", intent.body);
    assert.equal(started.response.statusCode, 200, JSON.stringify(started.body));
    await f.jobs.idle();
    return (await f.local("GET", "/jobs/" + operationId)).body;
  }
  return { ...f, binding, source, repo, payload, id, execute };
}
