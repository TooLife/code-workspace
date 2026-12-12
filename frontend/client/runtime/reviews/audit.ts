import fs from "node:fs";
import path from "node:path";
import { GitCommandError, runGit } from "../git/commands.ts";
import { branchScope, frozenRefs, scopeStatus } from "./branch-scope.ts";
import { readableReport } from "./report-format.ts";
async function git(cwd: string, args: string[], timeoutMs = 120_000) {
  try {
    return await runGit(
      cwd,
      ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
      { timeoutMs },
    );
  } catch (error) {
    if (error instanceof GitCommandError)
      throw Object.assign(error, { code: error.exitCode, output: error.stdout });
    throw error;
  }
}
/** Cold partial clones of a large remote can exceed the default two minutes. */
const SNAPSHOT_TIMEOUT_MS = 600_000;

async function insideWorkTree(cwd: string) {
  try {
    return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

async function isGitRepo(cwd: string) {
  try {
    await git(cwd, ["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

function filterRejected(error: unknown) {
  return error instanceof Error && /filter/i.test(error.message);
}

function sourceDirectory(root: string, repositoryId: string) {
  return path.join(root, "..", "sources", repositoryId.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

async function cloneSource(cache: string, local: string, remote: string) {
  const parent = path.dirname(cache);
  fs.mkdirSync(parent, { recursive: true });
  if (local) {
    // Bare cache stores every remote branch as a head, so the run clone maps them to origin/*.
    await git(parent, ["clone", "--bare", "--local", "--", local, cache]);
    return;
  }
  try {
    await git(
      parent,
      ["clone", "--bare", "--filter=blob:none", "--", remote, cache],
      SNAPSHOT_TIMEOUT_MS,
    );
  } catch (error) {
    fs.rmSync(cache, { recursive: true, force: true });
    if (!filterRejected(error)) throw error;
    await git(parent, ["clone", "--bare", "--no-local", "--", remote, cache], SNAPSHOT_TIMEOUT_MS);
  }
}

async function materializeSnapshot(
  root: string,
  directory: string,
  repo: ReviewInput["mounts"][number],
) {
  let remote = repo.remote_url?.trim() || "";
  const local =
    repo.canonical_path && (await insideWorkTree(repo.canonical_path)) ? repo.canonical_path : "";
  if (!remote) {
    if (!local) throw new Error("请配置远程仓库地址或有效本地来源");
    remote = await git(local, ["config", "--get", "remote.origin.url"]);
  }
  const localRemote = path.isAbsolute(remote) && fs.existsSync(remote);
  if (
    (!localRemote && !/^(https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(remote)) ||
    remote.includes("::") ||
    /[\s\x00-\x1f]/.test(remote) ||
    /https?:\/\/[^/]*@/.test(remote)
  )
    throw new Error("远端地址无效");
  const cache = sourceDirectory(root, repo.repository_id);
  if (!(await isGitRepo(cache))) {
    fs.rmSync(cache, { recursive: true, force: true });
    await cloneSource(cache, local, remote);
  }
  const origin = await git(cache, ["config", "--get", "remote.origin.url"]).catch(() => "");
  if (origin !== remote) await git(cache, ["remote", "set-url", "origin", remote]);
  // Heads in the bare cache, no depth: a single-branch local clone must still see every remote branch.
  await git(
    cache,
    ["fetch", "--no-tags", "--prune", "origin", "+refs/heads/*:refs/heads/*"],
    SNAPSHOT_TIMEOUT_MS,
  );
  fs.rmSync(directory, { recursive: true, force: true });
  await git(path.dirname(directory), ["clone", "--local", "--no-checkout", "--", cache, directory]);
}
export interface ReviewInput {
  version: { id: string; name: string; archived_at: string | null };
  requirements: Array<{ id: string; key: string }>;
  mounts: Array<{
    repository_id: string;
    requirement_id: string;
    alias: string;
    branch: string;
    canonical_path: string;
    remote_url: string | null;
    review_enabled: number;
    compare_branch?: string;
  }>;
}
export function reviewCloneDirectory(root: string, repositoryId: string) {
  return path.join(root, repositoryId.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

export async function auditLocalVersion(
  initial: ReviewInput,
  root: string,
  runId: string,
  inputHash: string,
  body: { production?: string; staging?: string },
  log: (line: string) => void,
) {
  const createdAt = new Date().toISOString();
  if (!initial.version || initial.version.archived_at) throw new Error("请选择未归档版本");
  const includedMounts = initial.mounts.filter((mount) => mount.review_enabled !== 0);
  const excludedRepositories = [
    ...new Map(
      initial.mounts
        .filter((mount) => mount.review_enabled === 0)
        .map((mount) => [
          mount.repository_id,
          {
            repositoryId: mount.repository_id,
            alias: mount.alias,
            reason: "配置项目（已关闭参与版本审查）",
          },
        ]),
    ).values(),
  ];
  if (!includedMounts.length) throw new Error("所有关联仓库均已排除，无可审查的业务仓库");
  const production = body.production || "production",
    staging = body.staging || "staging";
  const valid = (value: unknown) =>
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes("..") &&
    !value.endsWith("/");
  if (!valid(production) || !valid(staging) || production === staging)
    throw new Error("请填写不同的有效生产、UAT 分支名");
  fs.mkdirSync(root, { recursive: true });
  const results: any[] = [],
    folders: Array<{ name: string; path: string }> = [];
  const groups = [...new Set(includedMounts.map((mount) => mount.repository_id))];
  /** Repositories whose every branch turned out unchanged, correct once the snapshot proves it. */
  const emptyRepositories = new Set<string>();
  excludedRepositories.forEach((repo) => log("已排除：" + repo.alias + "（" + repo.reason + "）"));
  // Repositories found unchanged leave the run, so the denominator must shrink with them; the
  // progress step reads the latest total, not the count queued at the start.
  let kept = 0;
  const reportTotal = (remaining: number) => log("审查仓库总数：" + (kept + remaining));
  reportTotal(groups.length);
  for (const [index, repositoryId] of groups.entries()) {
    const entries = includedMounts.filter((entry) => entry.repository_id === repositoryId),
      repo = entries[0];
    const directory = reviewCloneDirectory(root, repositoryId);
    const result: any = {
      repositoryId,
      alias: repo.alias,
      status: "ERROR",
      branches: [],
      extraCommits: [],
      manualChecks: [],
      refs: {},
    };
    results.push(result);
    try {
      log("获取远端仓库：" + repo.alias);
      await materializeSnapshot(root, directory, repo);
      result.remoteRefs = await frozenRefs(git, directory);
      // Distinct prefix: this probes the repository, it does not mark it as part of the review.
      log("已获取远端快照：" + repo.alias);
      const cleanBranchName = (branch: string) =>
        branch
          .replace(/^refs\/remotes\/origin\//, "")
          .replace(/^origin\//, "")
          .replace(/^refs\/heads\//, "");
      // A missing name is that branch's own anomaly: the rest of the repository still gets
      // reviewed, so one stale record cannot hide every other branch in the same repository.
      const resolveOptional = async (branch: string) => {
        if (!valid(branch)) return { sha: "", error: "需求分支名无效或缺失" };
        const clean = cleanBranchName(branch);
        const ref = result.remoteRefs.find(
          (item: { name: string; sha: string }) => item.name === clean,
        );
        return ref
          ? { sha: ref.sha as string, error: "" }
          : { sha: "", error: repo.alias + "：远端分支不存在：" + clean };
      };
      const resolveBranch = async (branch: string) => {
        const { sha, error } = await resolveOptional(branch);
        if (!sha) throw new Error(error);
        return sha;
      };
      // A branch that has not moved past its comparison branch carries nothing to ship; it only
      // brought the repository in as context. Unresolvable comparisons stay in scope.
      const compareName = (repo.compare_branch || "").replace(/^origin\//, "") || production;
      const baseSha = await resolveBranch(compareName).catch(() => "");
      const activeEntries = [];
      for (const entry of entries) {
        if (!baseSha) {
          activeEntries.push(entry);
          continue;
        }
        const tip = await resolveBranch(entry.branch).catch(() => "");
        const ahead = tip
          ? Number(
              await git(directory, ["rev-list", "--count", baseSha + ".." + tip]).catch(() => "1"),
            )
          : 1;
        if (ahead > 0) activeEntries.push(entry);
        else
          log(entry.alias + "：" + entry.branch + " 相对 " + compareName + " 无改动，不纳入审查");
      }
      if (!activeEntries.length) {
        // Nothing in this repository changed; drop the result rather than report an empty pass.
        results.splice(results.indexOf(result), 1);
        emptyRepositories.add(repositoryId);
        excludedRepositories.push({
          repositoryId,
          alias: repo.alias,
          reason: "分支相对 " + compareName + " 无改动",
        });
        log("已排除：" + repo.alias + "（分支相对 " + compareName + " 无改动）");
        // Already-cloned repositories still count as fetched; the total now excludes this one.
        reportTotal(groups.length - index - 1);
        continue;
      }
      entries.length = 0;
      entries.push(...activeEntries);
      folders.push({ name: repo.alias, path: directory });
      kept += 1;
      log("仓库快照已获取：" + repo.alias);
      const p = await resolveBranch(production),
        s = await resolveBranch(staging);
      result.refs = { production: p, staging: s };
      for (const branch of [...new Set(activeEntries.map((entry) => entry.branch))]) {
        const resolution = await resolveOptional(branch);
        result.branches.push({
          name: branch,
          sha: resolution.sha,
          ...(resolution.error ? { unresolved: resolution.error } : {}),
          requirementIds: activeEntries
            .filter((entry) => entry.branch === branch)
            .map((entry) => entry.requirement_id),
        });
        if (resolution.error) log(resolution.error);
      }
      log("开始完整性检查：" + repo.alias);
      let mergeConflict = false;
      try {
        await git(directory, ["merge-tree", "--write-tree", p, s]);
      } catch (error) {
        const failure = error as { code?: number; output?: string };
        if (failure.code !== 1) throw error;
        mergeConflict = true;
        result.conflicts = failure.output || "存在合并冲突";
        log(repo.alias + "：staging 合入 production 冲突");
      }
      await git(directory, ["checkout", "--detach", s]);
      Object.assign(
        result,
        await branchScope(
          git,
          directory,
          p,
          s,
          result.remoteRefs,
          result.branches,
          production,
          staging,
        ),
      );
      result.status = scopeStatus(mergeConflict, result.branches, result.nonVersionEntries);
      log(repo.alias + "：" + result.status);
    } catch (error) {
      result.error = error instanceof Error ? error.message : "仓库检查失败";
      log(repo.alias + "：检查失败");
    }
  }
  const coveredMounts = initial.mounts.filter(
    (mount) => !emptyRepositories.has(mount.repository_id),
  );
  const uncoveredRequirements = (initial.requirements as Array<{ id: string; key: string }>).filter(
    (requirement) => !coveredMounts.some((mount) => mount.requirement_id === requirement.id),
  );
  const stale = false;
  const result = stale
    ? "STALE"
    : results.some((repo) => ["ERROR", "CONFLICT"].includes(repo.status))
      ? "BLOCKED"
      : uncoveredRequirements.length || results.some((repo) => repo.status === "WARN")
        ? "WARN"
        : "PASS";
  const workspaceFile = path.join(
    root,
    "version-" + initial.version!.name.replace(/[^A-Za-z0-9._-]/g, "-") + ".code-workspace",
  );
  fs.writeFileSync(
    workspaceFile,
    JSON.stringify(
      { folders, settings: { "codeWorkspace.description": "隔离审查快照；请勿用于发布推送" } },
      null,
      2,
    ),
  );
  if (!results.length) throw new Error("所有关联分支相对基线分支均无改动，无可审查的仓库");
  const snapshot = {
    type: "release-integrity",
    formatVersion: 5,
    version: initial.version,
    input: initial,
    inputHash: inputHash,
    production,
    staging,
    results,
    excludedRepositories,
    uncoveredRequirements,
    workspaceFile,
    stale,
  };
  const report = readableReport(snapshot, result, createdAt, runId);
  fs.writeFileSync(path.join(root, "report.md"), report, { mode: 0o600 });
  fs.writeFileSync(path.join(root, "snapshot.json"), JSON.stringify(snapshot, null, 2), {
    mode: 0o600,
  });

  return { runId, result, report, workspaceFile, snapshot, createdAt };
}
