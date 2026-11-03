import fs from "node:fs";
import path from "node:path";
import { GitCommandError, runGit } from "./commands.ts";
type Mount = { folder_path: string; commit_compare_branch?: string };
const PAGE_SIZE = 20;
const SYNC_INTERVAL_MS = 30_000;
type ComparisonSnapshot = { commit: string; updatedAt: string } | { unavailable: string };
const comparisonSyncs = new Map<
  string,
  { checkedAt: number; pending: boolean; result: Promise<ComparisonSnapshot> }
>();

export function normalizeCommitCompareBranch(value: unknown): string | undefined {
  if (value === undefined) return "production";
  if (typeof value !== "string") return undefined;
  const branch = value.trim().replace(/^origin\//, "");
  if (!branch || branch.length > 200 || branch.startsWith("-") || branch.includes("@{"))
    return undefined;
  if (
    /[\s~^:?*\[\\\x00-\x1f]|\.\.|@\{|\/$/.test(branch) ||
    branch
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock") || part.endsWith("."))
  )
    return undefined;
  return branch;
}

async function git(cwd: string, args: string[]) {
  return runGit(cwd, args, { timeoutMs: 10_000 });
}

async function latestComparison(
  cwd: string,
  branch: string,
  force: boolean,
): Promise<ComparisonSnapshot> {
  if (!(await git(cwd, ["remote"])).split("\n").includes("origin"))
    return { unavailable: "仓库未配置 origin，无法读取最新 " + branch };
  const remoteRef = "refs/remotes/origin/" + branch;
  // Linked worktrees share remote refs; coalesce their concurrent refreshes.
  const common = fs.realpathSync(
    path.resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"])),
  );
  const key = common + "\0" + (await git(cwd, ["remote", "get-url", "origin"])) + "\0" + branch;
  const cached = comparisonSyncs.get(key);
  if (cached && (cached.pending || (!force && Date.now() - cached.checkedAt < SYNC_INTERVAL_MS)))
    return cached.result;
  const entry = {
    checkedAt: Date.now(),
    pending: true,
    result: Promise.resolve<ComparisonSnapshot>({ unavailable: "正在同步 " + branch }),
  };
  entry.result = (async (): Promise<ComparisonSnapshot> => {
    try {
      await runGit(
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
        { timeoutMs: 20_000 },
      );
      const commit = await git(cwd, ["rev-parse", "--verify", remoteRef + "^{commit}"]);
      return { commit, updatedAt: new Date().toISOString() };
    } catch {
      return { unavailable: "无法同步远端 " + branch + "，请检查网络、仓库权限和远端分支后重试" };
    } finally {
      entry.pending = false;
      entry.checkedAt = Date.now();
    }
  })();
  comparisonSyncs.set(key, entry);
  return entry.result;
}

/**
 * Whether a branch carries work of its own relative to its comparison branch. A mount that
 * only reuses the comparison branch, or a branch that has not diverged, is context rather than
 * a change the release has to ship. Anything that cannot be resolved counts as changed: a
 * missing repository must never quietly shrink the release.
 */
export async function branchHasChanges(
  cwd: string,
  branch: string,
  compareBranch: string,
): Promise<boolean> {
  if (!fs.existsSync(cwd)) return true;
  const baseline = normalizeCommitCompareBranch(compareBranch) || "production";
  const target = normalizeCommitCompareBranch(branch);
  if (!target) return true;
  try {
    const base = await latestComparison(cwd, baseline, false);
    if ("unavailable" in base) return true;
    const candidates = ["refs/remotes/origin/" + target, "refs/heads/" + target];
    for (const candidate of candidates) {
      try {
        const tip = await git(cwd, ["rev-parse", "--verify", "--end-of-options", candidate]);
        // A branch already merged into the baseline is no longer a change to ship.
        const ahead = Number(await git(cwd, ["rev-list", "--count", base.commit + ".." + tip]));
        return ahead > 0;
      } catch {
        /* Try the next form: a local branch may exist before it is fetched. */
      }
    }
    return true;
  } catch {
    return true;
  }
}

export async function readWorkspaceCommits(mount: Mount, offset = 0, refresh = false) {
  const compareBranch = normalizeCommitCompareBranch(mount.commit_compare_branch);
  const empty = {
    commits: [],
    total: 0,
    hasMore: false,
    branch: "",
    baseRef: "origin/" + (compareBranch || "production"),
  };
  if (!compareBranch) return { ...empty, unavailable: "仓库 Commit 对比分支配置无效" };
  if (!mount.folder_path || !fs.existsSync(mount.folder_path))
    return { ...empty, unavailable: "挂载路径不存在" };
  try {
    const head = await git(mount.folder_path, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const branch = (await git(mount.folder_path, ["branch", "--show-current"])) || "分离 HEAD";
    const base = await latestComparison(mount.folder_path, compareBranch, refresh);
    if ("unavailable" in base) return { ...empty, branch, unavailable: base.unavailable };
    try {
      await git(mount.folder_path, ["merge-base", base.commit, head]);
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1)
        return {
          ...empty,
          branch,
          unavailable: "当前分支与远端 " + compareBranch + " 没有共同历史",
        };
      throw error;
    }
    const range = base.commit + ".." + head;
    const total = Number(await git(mount.folder_path, ["rev-list", "--count", range]));
    // NUL delimiters preserve Unicode and punctuation in subjects and author names.
    const raw = await git(mount.folder_path, [
      "log",
      "--date-order",
      "--no-show-signature",
      "--format=%H%x00%h%x00%s%x00%an%x00%aI%x00",
      "--max-count=" + PAGE_SIZE,
      "--skip=" + offset,
      range,
      "--",
    ]);
    const fields = raw.split("\0");
    const commits = [];
    for (let index = 0; index + 5 <= fields.length; index += 5) {
      const hash = fields[index].trim();
      if (!hash) continue;
      commits.push({
        hash,
        shortHash: fields[index + 1],
        subject: fields[index + 2],
        author: fields[index + 3],
        authoredAt: fields[index + 4],
      });
    }
    return {
      commits,
      total,
      hasMore: offset + commits.length < total,
      branch,
      baseRef: empty.baseRef,
      baseUpdatedAt: base.updatedAt,
      head,
    };
  } catch {
    return { ...empty, unavailable: "无法读取 Git 提交记录，请检查仓库与本地引用" };
  }
}
