/**
 * 托管 CLI Agent 统一 Git Diff 验收闭环。
 * 在 CLI 启动前采集 Workspace 内各已挂载仓库的只读基线（分支、HEAD SHA、既有脏文件），
 * 在运行结束（含成功、失败、中止）后计算多仓代码变动、新增提交与受控截断的 Patch 预览，
 * 全程只读执行 Git 命令，兼容 macOS 与 Windows。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildUntrackedFileDiff,
  isIgnoredWorkbenchMetaPath,
  normalizeGitPath,
  parseNameStatusOutput,
  parseNumstat,
  parsePorcelainStatus,
  safeReadGit,
} from "../git/diff.ts";

export type AcceptanceRepoTarget = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
};

export type AcceptanceRequirementItem = {
  content: string;
  checked: boolean;
};

export type WorkspaceGitRepoBaseline = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
  branch: string;
  headSha: string;
  dirtyPaths: string[];
  /** 运行前已脏文件的只读内容指纹（sha256 或 size:mtime / DELETED），用于识别本轮未触动的历史脏文件。 */
  dirtyFingerprints: Record<string, string>;
};

export type WorkspaceGitBaseline = {
  capturedAt: string;
  repos: WorkspaceGitRepoBaseline[];
};

export type AcceptanceFileChange = {
  path: string;
  status: "M" | "A" | "D" | "R" | "U" | "??";
  insertions: number;
  deletions: number;
  binary?: boolean;
  preexistingDirty?: boolean;
  patch?: string;
  patchTruncated?: boolean;
};

export type AcceptanceCommitEntry = {
  sha: string;
  subject: string;
};

export type AcceptanceRepoReport = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
  branch: string;
  headBefore: string;
  headAfter: string;
  newCommits: AcceptanceCommitEntry[];
  files: AcceptanceFileChange[];
  /** 运行前已存在且本轮内容未发生任何变化的脏文件路径，不计入本轮变更数。 */
  untouchedPreexistingFiles?: string[];
  insertions: number;
  deletions: number;
};

export type ManagedCliAcceptanceReport = {
  collectedAt: string;
  hasChanges: boolean;
  totals: {
    scannedRepos: number;
    changedRepos: number;
    changedFiles: number;
    insertions: number;
    deletions: number;
    newCommits: number;
    untouchedPreexistingFiles?: number;
  };
  repos: AcceptanceRepoReport[];
  requirement?: {
    id: string;
    key?: string;
    title: string;
    acceptanceItems: AcceptanceRequirementItem[];
  };
};

const MAX_PATCH_FILES_PER_RUN = 24;
const MAX_PATCH_CHARS_PER_FILE = 6_000;
const MAX_TOTAL_PATCH_CHARS = 56_000;
const MAX_UNTRACKED_BYTES = 64 * 1024;
const MAX_FINGERPRINT_BYTES = 512 * 1024;
const MAX_NEW_COMMITS = 20;

function computeFileFingerprint(folderPath: string, relPath: string): string {
  const fullPath = path.join(folderPath, relPath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return `NONFILE:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    if (stat.size > MAX_FINGERPRINT_BYTES) {
      return `LARGE:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
    const buf = fs.readFileSync(fullPath);
    return `SHA256:${createHash("sha256").update(buf).digest("hex")}`;
  } catch {
    return "DELETED";
  }
}

async function isGitDirectory(dir: string): Promise<boolean> {
  if (!dir || !fs.existsSync(dir)) return false;
  const inside = await safeReadGit(dir, ["rev-parse", "--is-inside-work-tree"]);
  return inside?.trim() === "true";
}

/**
 * 解析 Workspace 内需要做验收扫描的仓库目录。
 * 当 Workspace 未显式登记子仓库时，若 `fallbackCwd` 自身是 Git 仓库则回退扫描它。
 */
export async function resolveAcceptanceRepoTargets(
  repos: AcceptanceRepoTarget[],
  fallbackCwd?: string,
): Promise<AcceptanceRepoTarget[]> {
  const seen = new Set<string>();
  const resolved: AcceptanceRepoTarget[] = [];

  for (const item of repos) {
    if (!item.folderPath) continue;
    const abs = path.resolve(item.folderPath);
    if (seen.has(abs)) continue;
    if (await isGitDirectory(abs)) {
      seen.add(abs);
      resolved.push({ ...item, folderPath: abs });
    }
  }

  if (resolved.length === 0 && fallbackCwd) {
    const abs = path.resolve(fallbackCwd);
    if (!seen.has(abs) && (await isGitDirectory(abs))) {
      resolved.push({
        alias: path.basename(abs) || "workspace",
        folderPath: abs,
      });
    }
  }
  return resolved;
}

/** 在 CLI 启动前抓取各仓库的只读 Git 基线。 */
export async function captureWorkspaceGitBaseline(
  targets: AcceptanceRepoTarget[],
): Promise<WorkspaceGitBaseline> {
  const repos: WorkspaceGitRepoBaseline[] = [];
  for (const target of targets) {
    const [branchRaw, headRaw, porcelainRaw] = await Promise.all([
      safeReadGit(target.folderPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
      safeReadGit(target.folderPath, ["rev-parse", "HEAD"]),
      safeReadGit(target.folderPath, ["status", "--porcelain=v1", "-uall"]),
    ]);
    const dirtyPaths = parsePorcelainStatus(porcelainRaw || "").map((entry) => entry.path);
    const dirtyFingerprints: Record<string, string> = {};
    for (const relPath of dirtyPaths) {
      dirtyFingerprints[relPath] = computeFileFingerprint(target.folderPath, relPath);
    }
    repos.push({
      ...(target.repositoryId ? { repositoryId: target.repositoryId } : {}),
      alias: target.alias,
      folderPath: target.folderPath,
      branch: (branchRaw || "").trim(),
      headSha: (headRaw || "").trim(),
      dirtyPaths,
      dirtyFingerprints,
    });
  }
  return {
    capturedAt: new Date().toISOString(),
    repos,
  };
}

/** 在 CLI 结束后对比基线与当前工作区，输出统一 Git Diff 验收报告。 */
export async function collectWorkspaceGitAcceptance(
  baseline: WorkspaceGitBaseline,
  requirement?: ManagedCliAcceptanceReport["requirement"],
): Promise<ManagedCliAcceptanceReport> {
  const repoReports: AcceptanceRepoReport[] = [];
  let totalPatchChars = 0;
  let totalPatchedFiles = 0;

  for (const base of baseline.repos) {
    if (!fs.existsSync(base.folderPath)) continue;
    const [branchRaw, headRaw, porcelainRaw] = await Promise.all([
      safeReadGit(base.folderPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
      safeReadGit(base.folderPath, ["rev-parse", "HEAD"]),
      safeReadGit(base.folderPath, ["status", "--porcelain=v1", "-uall"]),
    ]);
    const branch = (branchRaw || base.branch || "").trim();
    const headAfter = (headRaw || "").trim();
    const preDirtySet = new Set(base.dirtyPaths);

    // 1. Capture commits created during this run
    const newCommits: AcceptanceCommitEntry[] = [];
    const hasNewCommits = Boolean(base.headSha && headAfter && base.headSha !== headAfter);
    if (hasNewCommits) {
      const logOut = await safeReadGit(base.folderPath, [
        "log",
        `-${MAX_NEW_COMMITS}`,
        "--pretty=format:%h\t%s",
        `${base.headSha}..HEAD`,
      ]);
      for (const line of (logOut || "").split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [sha, ...rest] = line.split("\t");
        if (sha) newCommits.push({ sha: sha.trim(), subject: rest.join("\t").trim() });
      }
    }

    // 2. Gather tracked changes relative to baseline HEAD (captures both committed & uncommitted edits)
    const diffBaseRef = base.headSha || headAfter;
    const numstatArgs = diffBaseRef ? ["diff", "--numstat", diffBaseRef] : ["diff", "--numstat"];
    const nameStatusArgs = diffBaseRef
      ? ["diff", "--name-status", diffBaseRef]
      : ["diff", "--name-status"];

    const [numstatRaw, nameStatusRaw] = await Promise.all([
      safeReadGit(base.folderPath, numstatArgs),
      safeReadGit(base.folderPath, nameStatusArgs),
    ]);

    const numstatMap = parseNumstat(numstatRaw || "");
    const statusMap = parseNameStatusOutput(nameStatusRaw || "");

    const porcelainItems = parsePorcelainStatus(porcelainRaw || "");
    for (const entry of porcelainItems) {
      if (!statusMap.has(entry.path)) {
        statusMap.set(entry.path, entry.status);
      }
    }
    for (const filePath of numstatMap.keys()) {
      if (!statusMap.has(filePath)) {
        statusMap.set(filePath, "M");
      }
    }

    const files: AcceptanceFileChange[] = [];
    const untouchedPreexistingFiles: string[] = [];
    const sortedPaths = [...statusMap.keys()].sort((a, b) => a.localeCompare(b));
    let repoInsertions = 0;
    let repoDeletions = 0;

    let committedPaths = new Set<string>();
    if (hasNewCommits) {
      const committedRaw = await safeReadGit(base.folderPath, [
        "diff",
        "--name-only",
        `${base.headSha}..HEAD`,
      ]);
      committedPaths = new Set(
        (committedRaw || "")
          .split(/\r?\n/)
          .map((line) => normalizeGitPath(line))
          .filter((item) => !isIgnoredWorkbenchMetaPath(item)),
      );
    }

    for (const filePath of sortedPaths) {
      const status = statusMap.get(filePath) || "M";
      const stat = numstatMap.get(filePath);
      const preexistingDirty = preDirtySet.has(filePath);
      const beforeFp = base.dirtyFingerprints?.[filePath];
      if (preexistingDirty && beforeFp && !committedPaths.has(filePath)) {
        const afterFp = computeFileFingerprint(base.folderPath, filePath);
        if (afterFp === beforeFp) {
          untouchedPreexistingFiles.push(filePath);
          continue;
        }
      }

      let insertions = stat?.insertions ?? 0;
      let deletions = stat?.deletions ?? 0;
      let binary = stat?.binary ?? false;
      let patch: string | undefined;
      let patchTruncated = false;

      if (status === "??") {
        const untracked = buildUntrackedFileDiff(
          base.folderPath,
          filePath,
          MAX_PATCH_CHARS_PER_FILE,
          MAX_UNTRACKED_BYTES,
        );
        insertions = untracked.insertions;
        binary = untracked.binary;
        if (
          untracked.patch &&
          totalPatchedFiles < MAX_PATCH_FILES_PER_RUN &&
          totalPatchChars < MAX_TOTAL_PATCH_CHARS
        ) {
          patch = untracked.patch;
          patchTruncated = Boolean(untracked.patchTruncated);
          totalPatchedFiles += 1;
          totalPatchChars += patch.length;
        }
      } else if (
        !binary &&
        totalPatchedFiles < MAX_PATCH_FILES_PER_RUN &&
        totalPatchChars < MAX_TOTAL_PATCH_CHARS
      ) {
        const patchArgs = diffBaseRef
          ? ["diff", "--no-color", "-U3", diffBaseRef, "--", filePath]
          : ["diff", "--no-color", "-U3", "--", filePath];
        const rawPatch = (await safeReadGit(base.folderPath, patchArgs)) || "";
        if (rawPatch.trim()) {
          const remaining = Math.max(400, MAX_TOTAL_PATCH_CHARS - totalPatchChars);
          const cap = Math.min(MAX_PATCH_CHARS_PER_FILE, remaining);
          if (rawPatch.length > cap) {
            patch = `${rawPatch.slice(0, cap)}\n…[Diff 已截断]`;
            patchTruncated = true;
          } else {
            patch = rawPatch;
          }
          totalPatchedFiles += 1;
          totalPatchChars += patch.length;
        }
      }

      repoInsertions += insertions;
      repoDeletions += deletions;
      files.push({
        path: filePath,
        status,
        insertions,
        deletions,
        ...(binary ? { binary: true } : {}),
        ...(preexistingDirty ? { preexistingDirty: true } : {}),
        ...(patch ? { patch } : {}),
        ...(patchTruncated ? { patchTruncated: true } : {}),
      });
    }

    repoReports.push({
      ...(base.repositoryId ? { repositoryId: base.repositoryId } : {}),
      alias: base.alias,
      folderPath: base.folderPath,
      branch,
      headBefore: base.headSha,
      headAfter,
      newCommits,
      files,
      ...(untouchedPreexistingFiles.length ? { untouchedPreexistingFiles } : {}),
      insertions: repoInsertions,
      deletions: repoDeletions,
    });
  }

  const changedRepos = repoReports.filter((r) => r.files.length > 0 || r.newCommits.length > 0);
  const changedFiles = repoReports.reduce((sum, r) => sum + r.files.length, 0);
  const insertions = repoReports.reduce((sum, r) => sum + r.insertions, 0);
  const deletions = repoReports.reduce((sum, r) => sum + r.deletions, 0);
  const newCommits = repoReports.reduce((sum, r) => sum + r.newCommits.length, 0);
  const untouchedPreexistingTotal = repoReports.reduce(
    (sum, r) => sum + (r.untouchedPreexistingFiles?.length ?? 0),
    0,
  );

  return {
    collectedAt: new Date().toISOString(),
    hasChanges: changedFiles > 0 || newCommits > 0,
    totals: {
      scannedRepos: repoReports.length,
      changedRepos: changedRepos.length,
      changedFiles,
      insertions,
      deletions,
      newCommits,
      ...(untouchedPreexistingTotal > 0
        ? { untouchedPreexistingFiles: untouchedPreexistingTotal }
        : {}),
    },
    repos: repoReports,
    ...(requirement ? { requirement } : {}),
  };
}
