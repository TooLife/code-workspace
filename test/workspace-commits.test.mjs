import { attachAssistant } from "./helpers/assistant.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readWorkspaceCommits } from "../apps/app-server/src/modules/commits/service.ts";
import { buildServer } from "./helpers/server.mjs";

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-commits-"));
  const repo = path.join(parent, "cw-test", "core");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-b", "production");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "测试作者");
  git("commit", "--allow-empty", "-m", "基线已有提交");
  const base = git("rev-parse", "HEAD");
  const remote = path.join(parent, "origin.git");
  execFileSync("git", ["clone", "--bare", repo, remote], { stdio: "pipe" });
  git("remote", "add", "origin", remote);
  git("fetch", "origin");
  git("checkout", "-b", "feature");
  const mount = { folder_path: repo, from_ref: "production" };
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, repo, remote, git, base, mount };
}

test("latest remote production wins over stale local refs and recorded From Branch", async (t) => {
  const f = fixture(t);
  f.git("checkout", "production");
  for (let i = 0; i < 21; i++) f.git("commit", "--allow-empty", "-m", "已经发布 " + i);
  const latestProduction = f.git("rev-parse", "HEAD");
  f.git("push", "origin", "production");
  f.git("checkout", "feature");
  f.git("merge", "--ff-only", "production");
  f.git("commit", "--allow-empty", "-m", "唯一未发布的提交");
  const head = f.git("rev-parse", "HEAD");
  f.git("branch", "-f", "production", f.base);
  f.git("update-ref", "refs/remotes/origin/production", f.base);
  assert.equal(Number(f.git("rev-list", "--count", "production..HEAD")), 22);
  const result = await readWorkspaceCommits(f.mount);
  assert.equal(result.total, 1);
  assert.equal(result.baseRef, "origin/production");
  assert.deepEqual(
    result.commits.map((c) => c.hash),
    [head],
  );
  assert.equal(f.git("rev-parse", "origin/production"), latestProduction);
  assert.equal(f.git("rev-parse", "production"), f.base);
  assert.equal(f.git("branch", "--show-current"), "feature");
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal((await readWorkspaceCommits({ ...f.mount, from_ref: "other-baseline" })).total, 1);
  f.git("push", "origin", "feature:production");
  assert.equal((await readWorkspaceCommits(f.mount, 0, true)).total, 0);
});

test("commits contain only branch additions after production advances; fetching preserves the working tree", async (t) => {
  const f = fixture(t);
  assert.equal((await readWorkspaceCommits(f.mount)).total, 0);
  f.git("commit", "--allow-empty", "-m", "迁移：fruits 接口 | 第一轮");
  const feature = f.git("rev-parse", "HEAD");
  f.git("checkout", "production");
  f.git("commit", "--allow-empty", "-m", "其他需求的基线更新");
  f.git("push", "origin", "production");
  f.git("checkout", "feature");
  f.git("merge", "--no-edit", "production");
  const before = f.git("rev-parse", "HEAD");
  const result = await readWorkspaceCommits(f.mount, 0, true);
  assert.equal(result.total, 2);
  assert.equal(result.branch, "feature");
  assert.equal(
    result.commits.find((c) => c.hash === feature).subject,
    "迁移：fruits 接口 | 第一轮",
  );
  assert.equal(result.commits.find((c) => c.hash === feature).author, "测试作者");
  assert.ok(
    result.commits.every((c) => !["基线已有提交", "其他需求的基线更新"].includes(c.subject)),
  );
  assert.equal(f.git("rev-parse", "HEAD"), before);
  assert.equal(f.git("status", "--porcelain"), "");
  // Once merged into the baseline, the branch no longer has unique commits.
  f.git("update-ref", "refs/heads/production", before);
  f.git("push", "origin", "production");
  assert.equal((await readWorkspaceCommits(f.mount, 0, true)).total, 0);
});

test("commit pages cover all additions without duplicates and resolve remote-only bare baselines", async (t) => {
  const f = fixture(t);
  f.git("update-ref", "refs/remotes/origin/production", f.base);
  f.git("branch", "-D", "production");
  for (let index = 0; index < 24; index++)
    f.git("commit", "--allow-empty", "-m", "本次提交 " + index);
  const first = await readWorkspaceCommits(f.mount);
  const second = await readWorkspaceCommits(f.mount, 20);
  assert.equal(first.baseRef, "origin/production");
  assert.equal(first.total, 24);
  assert.equal(first.commits.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(second.commits.length, 4);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.commits, ...second.commits].map((c) => c.hash)).size, 24);
  assert.equal(first.commits[0].subject, "本次提交 23");
});

test("missing or unrelated baselines report an explanation instead of the entire history", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "新提交");
  assert.equal((await readWorkspaceCommits({ ...f.mount, from_ref: "" })).total, 1);
  f.git("remote", "remove", "origin");
  assert.match((await readWorkspaceCommits(f.mount)).unavailable, /未配置 origin/);
  f.git("remote", "add", "origin", f.remote);
  assert.match(
    (await readWorkspaceCommits({ ...f.mount, folder_path: path.join(f.repo, "missing") }))
      .unavailable,
    /路径不存在/,
  );
  f.git("checkout", "--orphan", "unrelated");
  f.git("commit", "--allow-empty", "-m", "无关历史");
  assert.match((await readWorkspaceCommits(f.mount)).unavailable, /没有共同历史/);
  assert.deepEqual((await readWorkspaceCommits(f.mount)).commits, []);
});

test("failed refresh or deleted production never falls back to a stale remote-tracking ref", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "未发布提交");
  assert.equal((await readWorkspaceCommits(f.mount)).total, 1);
  f.git("remote", "set-url", "origin", path.join(f.parent, "missing-origin.git"));
  const failed = await readWorkspaceCommits(f.mount, 0, true);
  assert.match(failed.unavailable, /无法同步远端 production/);
  assert.deepEqual(failed.commits, []);
  assert.equal(f.git("rev-parse", "origin/production"), f.base);
  f.git("remote", "set-url", "origin", f.remote);
  execFileSync("git", ["--git-dir", f.remote, "update-ref", "-d", "refs/heads/production"], {
    stdio: "pipe",
  });
  const deleted = await readWorkspaceCommits(f.mount, 0, true);
  assert.match(deleted.unavailable, /无法同步远端 production/);
  assert.deepEqual(deleted.commits, []);
});

test("configured comparison branch fetches its latest remote ref and keeps caches separate", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "新提交");
  assert.equal((await readWorkspaceCommits(f.mount)).total, 1);
  f.git("push", "origin", "HEAD:refs/heads/release/next");
  f.git("update-ref", "refs/remotes/origin/release/next", f.base);
  const custom = { ...f.mount, commit_compare_branch: "origin/release/next" };
  const result = await readWorkspaceCommits(custom);
  assert.equal(result.baseRef, "origin/release/next");
  assert.equal(result.total, 0);
  assert.equal((await readWorkspaceCommits(f.mount)).total, 1);
  f.git("commit", "--allow-empty", "-m", "后续提交");
  assert.equal((await readWorkspaceCommits(custom)).total, 1);
  f.git("push", "origin", "HEAD:refs/heads/release/next");
  assert.equal((await readWorkspaceCommits(custom, 0, true)).total, 0);
  assert.match(
    (await readWorkspaceCommits({ ...f.mount, commit_compare_branch: "unknown" })).unavailable,
    /无法同步远端 unknown/,
  );
});

test("repository configuration persists across indexing and restart and changes Workspace commit comparison", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "业务提交");
  f.git("push", "origin", "HEAD:refs/heads/release/next");
  fs.writeFileSync(
    path.join(f.parent, "cw-test", "test.code-workspace"),
    JSON.stringify({
      folders: [{ name: "core", path: "core" }],
      settings: {
        "codeWorkspace.repos": [
          { alias: "core", branch: "feature", from_branch: "production", from_mode: "checkout" },
        ],
      },
    }),
  );
  const options = {
    parent: f.parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(f.parent, "settings.json"),
    auth: false,
    watch: false,
  };
  let app = await buildServer(options);
  t.after(() => app.close());
  const helper = await attachAssistant(app, f.parent);
  t.after(() => helper.app.close());
  const ws = (await app.inject({ url: "/api/workspaces" })).json()[0];
  const repo = (await app.inject({ url: "/api/repositories" })).json()[0];
  assert.equal(repo.commitCompareBranch, "production");
  const route = `/workspaces/${ws.id}/repositories/0/commits`;
  assert.equal((await helper.local("GET", route)).json().total, 1);
  const payload = {
    path: "",
    subpath: "",
    remoteUrl: "",
    commitCompareBranch: "origin/release/next",
    reviewEnabled: false,
  };
  const saved = await app.inject({ method: "PATCH", url: "/api/repositories/" + repo.id, payload });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().commitCompareBranch, "release/next");
  assert.equal(saved.json().reviewEnabled, 0);
  assert.equal(
    (await helper.local("GET", route + "?compareBranch=release%2Fnext")).json().total,
    0,
  );
  assert.equal(
    (await app.inject({ url: `/api/workspaces/${ws.id}` })).json().repositories[0]
      .commitCompareBranch,
    "release/next",
  );
  await app.inject({ url: "/api/workspaces" });
  await app.close();
  app = await buildServer(options);
  const persisted = (await app.inject({ url: "/api/repositories/" + repo.id })).json();
  assert.equal(persisted.commitCompareBranch, "release/next");
  assert.equal(persisted.reviewEnabled, 0);
  for (const branch of [
    "",
    null,
    17,
    "-main",
    "main:refs/heads/evil",
    "main\nother",
    "main..bad",
    "@{-1}",
  ]) {
    assert.equal(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/repositories/" + repo.id,
          payload: { ...payload, commitCompareBranch: branch },
        })
      ).statusCode,
      400,
    );
  }
  const preserved = await app.inject({
    method: "PATCH",
    url: "/api/repositories/" + repo.id,
    payload: { path: "", subpath: "", remoteUrl: "" },
  });
  assert.equal(preserved.json().commitCompareBranch, "release/next");
  assert.equal(preserved.json().reviewEnabled, 0);
  const created = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: {
      alias: "remote-only",
      remoteUrl: "https://example.com/team/repo.git",
      commitCompareBranch: "main",
      reviewEnabled: false,
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().commitCompareBranch, "main");
  assert.equal(created.json().reviewEnabled, 0);
  const defaults = await app.inject({
    method: "POST",
    url: "/api/repositories",
    payload: { alias: "default-repo", remoteUrl: "https://example.com/team/default.git" },
  });
  assert.equal(defaults.statusCode, 201);
  assert.equal(defaults.json().commitCompareBranch, "production");
});

test("workspace commit API scopes mounts and validates paging, and web Codex control routes are retired", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "实际业务提交");
  fs.writeFileSync(
    path.join(f.parent, "cw-test", "test.code-workspace"),
    JSON.stringify({
      folders: [{ name: "core", path: "core" }],
      settings: {
        "codeWorkspace.repos": [
          { alias: "core", branch: "feature", from_branch: "production", from_mode: "checkout" },
        ],
      },
    }),
  );
  const app = await buildServer({
    parent: f.parent,
    projectRoot: process.cwd(),
    settingsFile: path.join(f.parent, "settings.json"),
    auth: false,
    watch: false,
  });
  t.after(() => app.close());
  const helper = await attachAssistant(app, f.parent);
  t.after(() => helper.app.close());
  const id = (await app.inject({ url: "/api/workspaces" })).json()[0].id;
  const route = `/workspaces/${id}/repositories/0/commits`;
  const response = await helper.local("GET", route);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().commits[0].subject, "实际业务提交");
  assert.equal((await helper.local("GET", route + "?offset=-1")).statusCode, 400);
  assert.equal((await helper.local("GET", route.replace("/0/", "/99/"))).statusCode, 404);
  assert.equal((await helper.local("GET", route.replace(id, "missing"))).statusCode, 404);
  for (const [method, suffix] of [
    ["GET", ""],
    ["GET", "/events"],
    ["POST", "/messages"],
    ["POST", "/stop"],
    ["POST", "/answer"],
  ]) {
    const result = await app.inject({
      method,
      url: `/api/workspaces/${id}/codex${suffix}`,
      ...(method === "POST" ? { payload: { text: "do not execute" } } : {}),
    });
    assert.equal(result.statusCode, 404);
  }
});
