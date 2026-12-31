import {
  createWorkspace,
  mergeMountedBranch,
  parseWorkspaceFile,
  readRemoteBranchCommits,
  runGit,
} from "../../client/runtime/index.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function configureTestCommitter(repo: string) {
  // 克隆不会继承源仓库的本地身份，测试仓库需各自配置，避免依赖开发机的全局 Git 设置。
  await runGit(repo, ["config", "user.name", "Tester"]);
  await runGit(repo, ["config", "user.email", "tester@example.test"]);
}

async function setupRemoteRepo(root: string) {
  const bare = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(seed, { recursive: true });
  await runGit(bare, ["init", "--bare", "-b", "production"]);
  await runGit(seed, ["init", "-b", "production"]);
  await configureTestCommitter(seed);
  fs.writeFileSync(path.join(seed, "a.txt"), "base\n");
  await runGit(seed, ["add", "."]);
  await runGit(seed, ["commit", "-m", "init production"]);
  await runGit(seed, ["remote", "add", "origin", bare]);
  await runGit(seed, ["push", "-u", "origin", "production"]);
  await runGit(seed, ["checkout", "-b", "test"]);
  await runGit(seed, ["push", "-u", "origin", "test"]);
  await runGit(seed, ["checkout", "-b", "feat/demo", "production"]);
  fs.writeFileSync(path.join(seed, "feat.txt"), "feature\n");
  await runGit(seed, ["add", "."]);
  await runGit(seed, ["commit", "-m", "feat: add demo"]);
  await runGit(seed, ["push", "-u", "origin", "feat/demo"]);
  return { bare, seed };
}

test("Checkout 模式保留真实 origin 远端地址，可正常合入 test 且记录 codeWorkspace.name", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-checkout-origin-"));
  const { bare } = await setupRemoteRepo(root);
  const cache = path.join(root, "repos", "alpha");
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  await runGit(path.dirname(cache), ["clone", bare, cache]);

  const created = await createWorkspace({
    parent: root,
    slug: "ws-checkout-origin",
    description: "checkout test",
    repositories: [
      {
        alias: "alpha",
        sourcePath: cache,
        branch: "feat/demo",
        fromBranch: "production",
        mode: "checkout",
      },
    ],
  });

  const dest = path.join(created.path, "alpha");
  const originUrl = await runGit(dest, ["remote", "get-url", "origin"]);
  assert.equal(fs.realpathSync(originUrl), fs.realpathSync(bare));

  await configureTestCommitter(dest);
  const merged = await mergeMountedBranch(dest, "feat/demo", "test");
  assert.equal(merged.status, "merged");

  // Rename sync: re-writing workspace file with a new slug keeps slug synced in settings
  await createWorkspace({
    parent: root,
    slug: "ws-checkout-renamed",
    description: "checkout test",
    workspaceDirectory: created.path,
    outputWorkspace: created.workspace,
    repositories: [
      {
        alias: "alpha",
        sourcePath: cache,
        branch: "feat/demo",
        fromBranch: "production",
        mode: "checkout",
      },
    ],
  });
  const parsed = parseWorkspaceFile(created.workspace);
  assert.equal(parsed?.slug, "ws-checkout-renamed");
  assert.equal(parsed?.repositories[0]?.fromBranch, "production");

  // Omitting fromBranch records empty from_branch so needsSync won't false-positive on virtual materialization
  await createWorkspace({
    parent: root,
    slug: "ws-checkout-renamed",
    description: "checkout test",
    workspaceDirectory: created.path,
    outputWorkspace: created.workspace,
    repositories: [
      {
        alias: "alpha",
        sourcePath: cache,
        branch: "feat/demo",
        mode: "checkout",
      },
    ],
  });
  const parsedEmptyFrom = parseWorkspaceFile(created.workspace);
  assert.equal(parsedEmptyFrom?.repositories[0]?.fromBranch, "");
});

test("虚拟或未挂载 Workspace 可通过远端缓存读取分支提交记录", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-remote-commits-"));
  const { bare } = await setupRemoteRepo(root);
  const cacheRoot = path.join(root, "remote-commits-cache");
  const page = await readRemoteBranchCommits(cacheRoot, bare, "feat/demo", "production", 0, true);
  assert.equal(page.unavailable, undefined);
  assert.equal(page.total, 1);
  assert.equal(page.commits[0]?.subject, "feat: add demo");
});
