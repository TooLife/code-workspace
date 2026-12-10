import { createHash } from "node:crypto";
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
const bareCaches = new Map<string, Promise<void>>();

export type CommitPage = {
  commits: Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authoredAt: string;
  }>;
  total: number;
  hasMore: boolean;
  branch: string;
  baseRef: string;
  baseUpdatedAt?: string;
  head?: string;
  unavailable?: string;
};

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

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Branch name for `refs/heads/<name>`, after dropping an origin or refs prefix. Commit ids are not branches. */
export function fromBranchName(value: string): string | undefined {
  const branch = value
    .trim()
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
  if (!branch || COMMIT_ID.test(branch)) return undefined;
  return normalizeCommitCompareBranch(branch);
}

/**
 * Update `refs/remotes/origin/<branch>` from the remote branch tip and return that commit.
 * No depth limit: a new branch must see the full remote tip, not a shallow cutoff.
 */
export async function fetchOriginBranchCommit(
  cwd: string,
  branch: string,
  timeoutMs = 120_000,
): Promise<string> {
  const name = fromBranchName(branch);
  if (!name) throw new Error("From 分支无效");
  const remoteRef = "refs/remotes/origin/" + name;
  await runGit(
    cwd,
    [
      "-c",
      "gc.auto=0",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "origin",
      "+refs/heads/" + name + ":" + remoteRef,
    ],
    { timeoutMs },
  );
  return runGit(cwd, ["rev-parse", "--verify", "--end-of-options", remoteRef + "^{commit}"], {
    timeoutMs: 10_000,
  });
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
      const commit = await fetchOriginBranchCommit(cwd, branch, 20_000);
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

async function commitsBetween(
  cwd: string,
  head: string,
  branch: string,
  base: { commit: string; updatedAt: string },
  compareBranch: string,
  offset: number,
  empty: CommitPage,
): Promise<CommitPage> {
  try {
    await git(cwd, ["merge-base", base.commit, head]);
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1)
      return { ...empty, branch, unavailable: "当前分支与远端 " + compareBranch + " 没有共同历史" };
    throw error;
  }
  const range = base.commit + ".." + head;
  const total = Number(await git(cwd, ["rev-list", "--count", range]));
  // NUL delimiters preserve Unicode and punctuation in subjects and author names.
  const raw = await git(cwd, [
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
}

export async function readWorkspaceCommits(mount: Mount, offset = 0, refresh = false) {
  const compareBranch = normalizeCommitCompareBranch(mount.commit_compare_branch);
  const empty: CommitPage = {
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
    return await commitsBetween(
      mount.folder_path,
      head,
      branch,
      base,
      compareBranch,
      offset,
      empty,
    );
  } catch {
    return { ...empty, unavailable: "无法读取 Git 提交记录，请检查仓库与本地引用" };
  }
}

function prepareBareCache(dir: string, remoteUrl: string) {
  const current = bareCaches.get(dir);
  if (current) return current;
  const created = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    // 裸仓库只保存远端引用，不检出分支，也不改用户正在使用的仓库。
    if (!fs.existsSync(path.join(dir, "HEAD"))) await runGit(dir, ["init", "--bare"]);
    const remotes = (await runGit(dir, ["remote"])).split("\n").filter(Boolean);
    if (!remotes.includes("origin")) await runGit(dir, ["remote", "add", "origin", remoteUrl]);
  })();
  bareCaches.set(dir, created);
  return created.finally(() => {
    if (bareCaches.get(dir) === created) bareCaches.delete(dir);
  });
}

/** 虚拟 Workspace 没有本机检出。按远程地址把个人分支和对比分支取到独立缓存后比较。 */
export async function readRemoteBranchCommits(
  cacheRoot: string,
  remoteUrl: string,
  branchName: string,
  compareName: string | undefined,
  offset = 0,
  refresh = false,
) {
  const compareBranch = normalizeCommitCompareBranch(compareName);
  const branch = normalizeCommitCompareBranch(branchName);
  const empty: CommitPage = {
    commits: [],
    total: 0,
    hasMore: false,
    branch: branch || "",
    baseRef: "origin/" + (compareBranch || "production"),
  };
  if (!compareBranch || !branch) return { ...empty, unavailable: "仓库分支或对比分支无效" };
  if (!remoteUrl || /[\s\x00]/.test(remoteUrl) || remoteUrl.length > 500)
    return { ...empty, unavailable: "仓库没有远程地址，无法在未挂载时拉取提交" };
  const dir = path.join(
    cacheRoot,
    createHash("sha256").update(remoteUrl).digest("hex").slice(0, 20),
  );
  try {
    await prepareBareCache(dir, remoteUrl);
    const head = await latestComparison(dir, branch, refresh);
    if ("unavailable" in head) return { ...empty, unavailable: head.unavailable };
    const base = await latestComparison(dir, compareBranch, refresh);
    if ("unavailable" in base) return { ...empty, unavailable: base.unavailable };
    return await commitsBetween(dir, head.commit, branch, base, compareBranch, offset, empty);
  } catch {
    return { ...empty, unavailable: "无法读取远端提交记录，请检查远程地址、网络和分支" };
  }
}
