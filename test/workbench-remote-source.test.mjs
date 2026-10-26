import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { prepared } from "./helpers/prepared-workspace.mjs";
import { scopeKey } from "../apps/assistant/src/state.ts";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
async function remoteFixture(t) {
  const f = await prepared(t);
  git(f.source, "checkout", "-b", "production");
  fs.writeFileSync(path.join(f.source, "release.txt"), "release\n");
  git(f.source, "add", ".");
  git(f.source, "commit", "-m", "production");
  const expected = git(f.source, "rev-parse", "HEAD");
  git(f.source, "checkout", "main");
  // Redirect only this test's HTTPS fixture URL through an isolated Git config.
  // The application still receives a remote-only definition and performs a real clone.
  const remote = "https://cwm-fixture.invalid/repo.git";
  const config = path.join(f.directory, "gitconfig");
  fs.writeFileSync(config, `[url "${pathToFileURL(f.source).href}"]\n  insteadOf = ${remote}\n`);
  const oldConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(() => {
    if (oldConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = oldConfig;
  });
  // Remove by repository ID so the fixture does not depend on account response shape.
  for (const key of Object.keys(f.store.state.repositories))
    if (key.endsWith(":" + f.repo.id)) delete f.store.state.repositories[key];
  f.store.save();
  assert.equal(
    (await f.central("PATCH", "/repositories/" + f.repo.id, { remoteUrl: remote })).response.status,
    200,
  );
  return { ...f, expected };
}

test("assistant clones a remote-only repository without creating a server copy", async (t) => {
  const f = await remoteFixture(t);
  const job = await f.execute();
  assert.equal(job.state, "succeeded", JSON.stringify(job));
  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  assert.equal(
    git(detail.folders[0].path, "rev-parse", "HEAD"),
    git(f.source, "rev-parse", "HEAD"),
  );
  assert.equal(fs.existsSync(path.join(f.centerRoot, "cw-sample")), false);
});

test("remote-only bare From branch resolves to origin and missing From fails before writing a Workspace", async (t) => {
  const f = await remoteFixture(t);
  async function change(fromRef, operation) {
    const result = await f.central(
      "PUT",
      `/workspaces/${f.id}/repositories`,
      {
        ...f.payload,
        repositories: [
          {
            repositoryId: f.repo.id,
            branch: "release-copy",
            branchAction: "create",
            fromRef,
            mode: "worktree",
          },
        ],
      },
      { "Idempotency-Key": operation },
    );
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    return f.execute(operation);
  }
  const missing = await change("does-not-exist", "missing-source");
  assert.equal(missing.state, "failed");
  assert.match(missing.error, /From Branch/);
  assert.equal(fs.existsSync(path.join(f.store.state.root, "cw-sample")), false);
  const created = await change("production", "valid-source");
  assert.equal(created.state, "succeeded", JSON.stringify(created));
  const detail = (await f.local("GET", `/workspaces/${f.id}/local-detail`)).body;
  assert.equal(git(detail.folders[0].path, "rev-parse", "HEAD"), f.expected);
  assert.equal(git(detail.folders[0].path, "branch", "--show-current"), "release-copy");
  assert.equal(fs.statSync(path.join(detail.folders[0].path, ".git")).isFile(), true);
});
