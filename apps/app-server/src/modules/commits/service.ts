import { isForeignAbsolutePath } from "@code-workspace/runtime";
import type { FastifyInstance } from "fastify";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GitCommandError, runGit } from "../../../../../packages/runtime/src/git/commands.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

type Mount = { folder_path: string; commit_compare_branch?: string };
const PAGE_SIZE = 20;
const SYNC_INTERVAL_MS = 30_000;
type ComparisonSnapshot = { commit: string; updatedAt: string } | { unavailable: string };
const comparisonSyncs = new Map<
  string,
  { checkedAt: number; pending: boolean; result: Promise<ComparisonSnapshot> }
>();

export function existingMountFolder(
  db: WorkbenchDatabase,
  repositoryId: string,
  branch: string,
  folderPath: string,
): string {
  if (folderPath && !isForeignAbsolutePath(folderPath) && fs.existsSync(folderPath))
    return folderPath;
  const rows = db
    .prepare(
      "SELECT folder_path AS folderPath FROM workspace_repositories WHERE repository_id = ? AND branch = ? AND folder_path != ''",
    )
    .all(repositoryId, branch) as Array<{ folderPath: string }>;
  return (
    rows.find(
      (row) =>
        row.folderPath && !isForeignAbsolutePath(row.folderPath) && fs.existsSync(row.folderPath),
    )?.folderPath || ""
  );
}

export function normalizeCommitCompareBranch(value: unknown): string | undefined {
  if (value === undefined) return "production";
  if (typeof value !== "string") return undefined;
  const branch = value.trim().replace(/^origin\//, "");
  if (!branch || branch.length > 200 || branch.startsWith("-") || branch.includes("@{"))
    return undefined;
  try {
    execFileSync("git", ["check-ref-format", "--branch", branch], {
      timeout: 3000,
      stdio: "ignore",
    });
    return branch;
  } catch {
    return undefined;
  }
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

export function registerWorkspaceCommits(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/workspaces/:id/repositories/:index/commits", async (request, reply) => {
    const { db } = contexts.current();
    const { id, index } = request.params as { id: string; index: string };
    const { offset = "0", refresh } = request.query as { offset?: string; refresh?: string };
    if (
      !/^\d+$/.test(index) ||
      !/^\d+$/.test(offset) ||
      !Number.isSafeInteger(Number(index)) ||
      !Number.isSafeInteger(Number(offset))
    )
      return reply.code(400).send({ error: "提交分页参数无效" });
    const workspace = db.prepare("SELECT id FROM workspaces WHERE id=?").get(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
    const mount = db
      .prepare(
        "SELECT wr.folder_path, wr.repository_id, wr.branch, r.commit_compare_branch FROM workspace_repositories wr JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id=? ORDER BY wr.sort_order LIMIT 1 OFFSET ?",
      )
      .get(id, Number(index)) as (Mount & { repository_id: string; branch: string }) | undefined;
    if (!mount) return reply.code(404).send({ error: "挂载仓库不存在" });
    return readWorkspaceCommits(
      {
        ...mount,
        folder_path: existingMountFolder(db, mount.repository_id, mount.branch, mount.folder_path),
      },
      Number(offset),
      refresh === "true",
    );
  });
}
