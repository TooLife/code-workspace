import fs from "node:fs";
import { runGit } from "../git/commands.ts";
import { isScriptCandidatePath } from "./script-changes.ts";

export type ConflictBranchInput = {
  branch: string;
  requirements: Array<{ id: string; key: string; title: string }>;
  workspaceSlugs: string[];
};

export type BranchDiffStat = {
  branch: string;
  resolvedRef: string;
  requirements: Array<{ key: string; title: string }>;
  changedFiles: string[];
  scriptFiles: string[];
  error?: string;
};

export type FileOverlapEntry = {
  path: string;
  isScript: boolean;
  branches: string[];
  requirementKeys: string[];
};

export type PairConflictCheck = {
  branchA: string;
  branchB: string;
  requirementsA: string[];
  requirementsB: string[];
  overlappingFiles: string[];
  conflictingFiles: string[];
  status: "git_conflict" | "semantic_overlap" | "clean" | "unchecked";
  detail?: string;
};

export type RepoConflictReport = {
  repositoryId: string;
  alias: string;
  repoDir: string;
  baseRef: string;
  status: "CONFLICT" | "WARN" | "PASS" | "SKIPPED";
  branches: BranchDiffStat[];
  overlaps: FileOverlapEntry[];
  scriptOverlaps: FileOverlapEntry[];
  pairChecks: PairConflictCheck[];
  reason?: string;
};

const MAX_PAIRS_PER_REPO = 28;
const MAX_FILES_PER_BRANCH = 400;

async function safeGit(
  cwd: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{
  ok: boolean;
  stdout: string;
  error: string;
}> {
  try {
    const stdout = await runGit(
      cwd,
      ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
      { timeoutMs },
    );
    return { ok: true, stdout, error: "" };
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    return { ok: false, stdout: "", error: message };
  }
}

async function resolveFirstValidRef(cwd: string, candidates: string[]): Promise<string> {
  for (const ref of candidates) {
    const trimmed = ref.trim();
    if (!trimmed) continue;
    const res = await safeGit(cwd, ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`]);
    if (res.ok && res.stdout.trim()) return trimmed;
  }
  return "";
}

function parseMergeTreeConflicts(rawOutput: string): string[] {
  const files = new Set<string>();
  for (const line of rawOutput.split(/\r?\n/)) {
    const conflictMatch = line.match(/CONFLICT\s+\([^)]+\):\s+.*?(?:in|for)\s+([^\s]+)\s*$/i);
    if (conflictMatch?.[1]) {
      files.add(conflictMatch[1].replace(/^["']|["']$/g, ""));
      continue;
    }
    const simpleMatch = line.match(/^\d{6}\s+[0-9a-f]{40}\s+[123]\t(.+)$/i);
    if (simpleMatch?.[1]) {
      files.add(simpleMatch[1].trim());
    }
  }
  return [...files];
}

/**
 * Pure read-only Git conflict & file-overlap detector for a single repository across
 * multiple release branches. Uses `git merge-tree --write-tree` (Git >= 2.38) so it
 * never mutates working trees, indexes, or branches.
 */
export async function analyzeRepositoryConflicts(options: {
  repositoryId: string;
  alias: string;
  repoDir: string;
  compareBranch?: string;
  branches: ConflictBranchInput[];
}): Promise<RepoConflictReport> {
  const { repositoryId, alias, repoDir, branches } = options;
  if (!repoDir || !fs.existsSync(repoDir)) {
    return {
      repositoryId,
      alias,
      repoDir: "",
      baseRef: "",
      status: "SKIPPED",
      branches: [],
      overlaps: [],
      scriptOverlaps: [],
      pairChecks: [],
      reason: "当前电脑尚未克隆该仓库",
    };
  }

  const compare = (options.compareBranch || "production").trim();
  const baseRef = await resolveFirstValidRef(repoDir, [
    `origin/${compare}`,
    compare,
    "origin/production",
    "production",
    "origin/main",
    "main",
    "origin/master",
    "master",
  ]);
  if (!baseRef) {
    return {
      repositoryId,
      alias,
      repoDir,
      baseRef: "",
      status: "SKIPPED",
      branches: [],
      overlaps: [],
      scriptOverlaps: [],
      pairChecks: [],
      reason: `未找到基线分支 ${compare}`,
    };
  }

  const branchStats: BranchDiffStat[] = [];
  for (const entry of branches) {
    const resolvedRef = await resolveFirstValidRef(repoDir, [
      entry.branch,
      `origin/${entry.branch}`,
    ]);
    if (!resolvedRef) {
      branchStats.push({
        branch: entry.branch,
        resolvedRef: "",
        requirements: entry.requirements.map((r) => ({ key: r.key, title: r.title })),
        changedFiles: [],
        scriptFiles: [],
        error: `本机仓库未找到分支引用 ${entry.branch}`,
      });
      continue;
    }
    const diffRes = await safeGit(repoDir, ["diff", "--name-only", `${baseRef}...${resolvedRef}`]);
    const changedFiles = diffRes.ok
      ? diffRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, MAX_FILES_PER_BRANCH)
      : [];
    const scriptFiles = changedFiles.filter((file) => isScriptCandidatePath(file));
    branchStats.push({
      branch: entry.branch,
      resolvedRef,
      requirements: entry.requirements.map((r) => ({ key: r.key, title: r.title })),
      changedFiles,
      scriptFiles,
      ...(diffRes.ok ? {} : { error: diffRes.error }),
    });
  }

  // Build file -> branches overlap map
  const fileMap = new Map<string, { branches: Set<string>; reqKeys: Set<string> }>();
  for (const stat of branchStats) {
    for (const file of stat.changedFiles) {
      const slot = fileMap.get(file) ?? { branches: new Set<string>(), reqKeys: new Set<string>() };
      slot.branches.add(stat.branch);
      for (const req of stat.requirements) slot.reqKeys.add(req.key);
      fileMap.set(file, slot);
    }
  }

  const overlaps: FileOverlapEntry[] = [];
  for (const [filePath, slot] of fileMap.entries()) {
    if (slot.branches.size >= 2) {
      overlaps.push({
        path: filePath,
        isScript: isScriptCandidatePath(filePath),
        branches: [...slot.branches],
        requirementKeys: [...slot.reqKeys],
      });
    }
  }
  overlaps.sort(
    (a, b) => Number(b.isScript) - Number(a.isScript) || b.branches.length - a.branches.length,
  );

  // Also capture multi-branch script changes even if different SQL files (potential DDL order/table conflict)
  const branchesWithScripts = branchStats.filter((b) => b.scriptFiles.length > 0);
  const scriptOverlaps: FileOverlapEntry[] =
    branchesWithScripts.length >= 2
      ? branchesWithScripts.flatMap((b) =>
          b.scriptFiles.map((file) => ({
            path: file,
            isScript: true,
            branches: [b.branch],
            requirementKeys: b.requirements.map((r) => r.key),
          })),
        )
      : [];

  // Pairwise dry-run 3-way merge via `git merge-tree --write-tree`
  const resolvedBranches = branchStats.filter((b) => Boolean(b.resolvedRef));
  const pairChecks: PairConflictCheck[] = [];
  let pairsChecked = 0;

  for (let i = 0; i < resolvedBranches.length && pairsChecked < MAX_PAIRS_PER_REPO; i += 1) {
    for (let j = i + 1; j < resolvedBranches.length && pairsChecked < MAX_PAIRS_PER_REPO; j += 1) {
      pairsChecked += 1;
      const a = resolvedBranches[i];
      const b = resolvedBranches[j];
      const setB = new Set(b.changedFiles);
      const overlappingFiles = a.changedFiles.filter((file) => setB.has(file));

      let conflictingFiles: string[] = [];
      let status: PairConflictCheck["status"] = overlappingFiles.length
        ? "semantic_overlap"
        : "clean";
      let detail = "";

      if (overlappingFiles.length > 0) {
        const mergeRes = await safeGit(repoDir, [
          "merge-tree",
          "--write-tree",
          "--name-only",
          a.resolvedRef,
          b.resolvedRef,
        ]);
        if (!mergeRes.ok) {
          const parsedConflicts = parseMergeTreeConflicts(mergeRes.error);
          if (parsedConflicts.length > 0 || /CONFLICT/i.test(mergeRes.error)) {
            conflictingFiles =
              parsedConflicts.length > 0 ? parsedConflicts : overlappingFiles.slice(0, 10);
            status = "git_conflict";
            detail = "Git 三方预合并存在文本冲突";
          } else if (/unknown option|usage: git merge-tree/i.test(mergeRes.error)) {
            status = "semantic_overlap";
            detail = "当前 Git 版本不支持 --write-tree，已保留文件重叠预警";
          } else {
            // Non-zero exit from merge-tree with --name-only prints conflicted paths on stdout/error
            const lines = mergeRes.error
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => overlappingFiles.includes(l));
            if (lines.length > 0) {
              conflictingFiles = [...new Set(lines)];
              status = "git_conflict";
              detail = "Git 三方预合并存在文本冲突";
            } else {
              conflictingFiles = overlappingFiles.slice(0, 10);
              status = "git_conflict";
              detail = "Git 三方预合并返回非零退出码（疑似合并冲突）";
            }
          }
        }
      }

      pairChecks.push({
        branchA: a.branch,
        branchB: b.branch,
        requirementsA: a.requirements.map((r) => r.key),
        requirementsB: b.requirements.map((r) => r.key),
        overlappingFiles,
        conflictingFiles,
        status,
        ...(detail ? { detail } : {}),
      });
    }
  }

  const hasGitConflict = pairChecks.some((p) => p.status === "git_conflict");
  const hasWarn =
    overlaps.length > 0 ||
    branchesWithScripts.length >= 2 ||
    branchStats.some((b) => Boolean(b.error));

  return {
    repositoryId,
    alias,
    repoDir,
    baseRef,
    status: hasGitConflict ? "CONFLICT" : hasWarn ? "WARN" : "PASS",
    branches: branchStats,
    overlaps,
    scriptOverlaps,
    pairChecks,
  };
}
