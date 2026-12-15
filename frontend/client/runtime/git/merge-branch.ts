import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitCommandError, runGit } from "./commands.ts";
import { normalizeCommitCompareBranch } from "./commits.ts";

/** 页面只提供这两个共享分支，避免把任意 ref 推到远端。 */
const MERGE_TARGETS = ["test", "staging"] as const;
export type MergeTarget = (typeof MERGE_TARGETS)[number];

export type BranchMergeResult =
  | { status: "merged"; source: string; target: MergeTarget; commit: string }
  | { status: "contained"; source: string; target: MergeTarget }
  | { status: "conflict"; source: string; target: MergeTarget; files: string[] };

const repoLocks = new Map<string, Promise<void>>();

function hooksPath() {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

/** 页面无法应答交互式 hook，合入和推送都走空 hooks 目录，避免卡在编辑器或确认提示。 */
function git(cwd: string, args: string[], timeoutMs = 30_000) {
  return runGit(cwd, ["-c", "core.hooksPath=" + hooksPath(), ...args], { timeoutMs });
}

function mergeRequest(sourceName: string, targetName: string) {
  const target = MERGE_TARGETS.find((name) => name === targetName);
  const source = normalizeCommitCompareBranch(sourceName);
  if (!target) throw new Error("只能合入 test 或 staging");
  if (!source) throw new Error("源分支名称无效");
  if (source === target) throw new Error("源分支与目标分支相同，无需合入");
  return { source, target };
}

async function withRepoLock<T>(key: string, run: () => Promise<T>) {
  const previous = repoLocks.get(key) ?? Promise.resolve();
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(
    () => current,
    () => current,
  );
  repoLocks.set(key, tail);
  await previous.catch(() => {});
  try {
    return await run();
  } finally {
    release();
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

async function requireCommitter(cwd: string) {
  const name = await git(cwd, ["config", "--get", "user.name"]).catch(() => "");
  const email = await git(cwd, ["config", "--get", "user.email"]).catch(() => "");
  // 分叉历史会生成合并提交；没有提交者身份时 Git 会在临时目录中途失败。
  if (!name.trim() || !email.trim())
    throw new Error("请先在本机 Git 配置 user.name 和 user.email，再合入分支");
}

async function fetchRemoteBranch(cwd: string, branch: string) {
  const remoteRef = "refs/remotes/origin/" + branch;
  // 只更新 origin/<branch> 这个远程跟踪引用，不移动本地分支，也不切换当前检出。
  await git(
    cwd,
    [
      "-c",
      "gc.auto=0",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "origin",
      "+refs/heads/" + branch + ":" + remoteRef,
    ],
    45_000,
  );
  return git(cwd, ["rev-parse", "--verify", "--end-of-options", remoteRef + "^{commit}"]);
}

/** 合入用的是远端个人分支。本机有远端没有的提交时直接拒绝，避免把未推送内容送进 test 或 staging。 */
async function remotePersonal(cwd: string, source: string) {
  let remoteSha = "";
  try {
    remoteSha = await fetchRemoteBranch(cwd, source);
  } catch {
    throw new Error("个人分支尚未推送到远程仓库，不能合入");
  }
  const localSha = await git(cwd, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    "refs/heads/" + source,
  ]).catch(() => "");
  if (localSha && !(await sourceAlreadyOnTarget(cwd, localSha, remoteSha)))
    throw new Error("个人分支有未推送的提交，请先推送到远程仓库后再合入");
  return remoteSha;
}

async function fetchTarget(cwd: string, target: MergeTarget) {
  const remotes = (await git(cwd, ["remote"])).split(/\r?\n/);
  if (!remotes.includes("origin")) throw new Error("仓库未配置 origin，无法合入远端 " + target);
  try {
    return await fetchRemoteBranch(cwd, target);
  } catch {
    throw new Error("无法同步远端 " + target + "，请检查网络、仓库权限和远端分支后重试");
  }
}

async function sourceAlreadyOnTarget(cwd: string, sourceSha: string, targetSha: string) {
  try {
    await git(cwd, ["merge-base", "--is-ancestor", sourceSha, targetSha]);
    return true;
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1) return false;
    throw error;
  }
}

async function mergeIntoTarget(
  temp: string,
  sourceSha: string,
  target: MergeTarget,
): Promise<{ conflict: string[] } | { commit: string }> {
  try {
    await git(temp, ["merge", "--no-edit", sourceSha], 45_000);
  } catch (error) {
    const listed = await git(temp, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "");
    await git(temp, ["merge", "--abort"]).catch(() => {});
    const files = listed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (files.length) return { conflict: files };
    const message = error instanceof Error ? error.message : "未知错误";
    throw new Error("合入 " + target + " 失败：" + message);
  }
  return { commit: await git(temp, ["rev-parse", "HEAD"]) };
}

async function pushTarget(temp: string, target: MergeTarget) {
  try {
    await git(temp, ["push", "origin", "HEAD:refs/heads/" + target], 60_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/non-fast-forward|\[rejected\]|fetch first/i.test(message))
      throw new Error("远端 " + target + " 已有新提交，未推送。请重试");
    throw new Error("推送到远端 " + target + " 失败：" + message);
  }
}

async function mergeInWorktree(
  cwd: string,
  source: string,
  target: MergeTarget,
): Promise<BranchMergeResult> {
  await requireCommitter(cwd);
  const targetSha = await fetchTarget(cwd, target);
  const sourceSha = await remotePersonal(cwd, source);
  if (await sourceAlreadyOnTarget(cwd, sourceSha, targetSha))
    return { status: "contained", source, target };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cwm-merge-"));
  let added = false;
  try {
    // 在临时分离头指针里合入，用户正在使用的检出和未提交改动保持原样。
    await git(cwd, ["worktree", "add", "--detach", temp, targetSha], 60_000);
    added = true;
    const merged = await mergeIntoTarget(temp, sourceSha, target);
    if ("conflict" in merged) return { status: "conflict", source, target, files: merged.conflict };
    await pushTarget(temp, target);
    return { status: "merged", source, target, commit: merged.commit };
  } finally {
    if (added) await git(cwd, ["worktree", "remove", "--force", temp]).catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
    await git(cwd, ["worktree", "prune"]).catch(() => {});
  }
}

/** 把已推送的个人分支合并进远端 test 或 staging。不切换调用方的当前检出。 */
export async function mergeMountedBranch(cwd: string, sourceName: string, targetName: string) {
  const { source, target } = mergeRequest(sourceName, targetName);
  if (!cwd || !fs.existsSync(cwd)) throw new Error("挂载路径不存在");
  const relative = await git(cwd, ["rev-parse", "--git-common-dir"]);
  const common = fs.realpathSync(path.resolve(cwd, relative));
  return withRepoLock(common, () => mergeInWorktree(cwd, source, target));
}
