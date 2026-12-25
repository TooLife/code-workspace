/**
 * 统一的跨平台只读多仓 Git Diff 与风险分类引擎。
 * 所有 Git 调用显式注入 `-c core.quotepath=false` 与禁 hooks 参数，
 * 确保 macOS 与 Windows 下中文路径不被八进制转义且全程无副作用。
 */
import fs from "node:fs";
import path from "node:path";
import { isScriptCandidatePath } from "../reviews/script-changes.ts";
import { tryGit } from "./commands.ts";

export type GitDiffScope = "working_tree" | "vs_base";

export type GitFileStatusCode = "M" | "A" | "D" | "R" | "U" | "??";

export type FileRiskTag = "ddl_or_script" | "config" | "dependency" | "test";

export type GitSummaryRepoTarget = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
  compareBranch?: string;
};

export type GitSummaryCommit = {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  authoredAt: string;
};

export type GitSummaryFile = {
  path: string;
  status: GitFileStatusCode;
  insertions: number;
  deletions: number;
  binary: boolean;
  isNewFile: boolean;
  staged: boolean;
  unstaged: boolean;
  riskTags: FileRiskTag[];
};

export type GitSummaryRepo = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
  branch: string;
  headSha: string;
  baseRef: string;
  mergeBaseSha: string;
  aheadCommits: GitSummaryCommit[];
  files: GitSummaryFile[];
  insertions: number;
  deletions: number;
  newFilesCount: number;
  available: boolean;
  unavailableReason?: string;
};

export type WorkspaceGitSummaryReport = {
  scope: GitDiffScope;
  collectedAt: string;
  repos: GitSummaryRepo[];
  totals: {
    scannedRepos: number;
    changedRepos: number;
    changedFiles: number;
    newFiles: number;
    insertions: number;
    deletions: number;
    aheadCommits: number;
  };
};

export type FileDiffContentResult = {
  path: string;
  status: GitFileStatusCode;
  binary: boolean;
  truncated: boolean;
  patch: string;
  sizeBytes?: number;
};

const MAX_UNTRACKED_BYTES = 256 * 1024;
const DEFAULT_MAX_PATCH_CHARS = 180_000;
const MAX_AHEAD_COMMITS = 30;

const DEPENDENCY_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "pyproject.toml",
  "uv.lock",
  "requirements.txt",
  "poetry.lock",
  "go.mod",
  "go.sum",
  "cargo.toml",
  "cargo.lock",
]);

function nullHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

/** 只读执行 Git：禁用路径八进制转义并隔离仓库 hooks。 */
export async function safeReadGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await tryGit(cwd, [
      "-c",
      "core.quotepath=false",
      "-c",
      `core.hooksPath=${nullHooksPath()}`,
      ...args,
    ]);
  } catch {
    return undefined;
  }
}

export function normalizeGitPath(raw: string): string {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  return unquoted.replaceAll("\\", "/");
}

export function isIgnoredWorkbenchMetaPath(relPath: string): boolean {
  const normalized = normalizeGitPath(relPath);
  return (
    !normalized ||
    normalized === ".cwm-handoff.md" ||
    normalized === ".cwm" ||
    normalized.startsWith(".cwm/")
  );
}

export function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function classifyFileRiskTags(relPath: string): FileRiskTag[] {
  const normalized = normalizeGitPath(relPath);
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  const tags: FileRiskTag[] = [];

  if (
    isScriptCandidatePath(normalized) ||
    /(?:^|\/)(?:alembic\/versions|migrations?|flyway|liquibase)\/[^/]+\.(?:sql|py|ts|js)$/i.test(
      lower,
    )
  ) {
    tags.push("ddl_or_script");
  }

  if (DEPENDENCY_BASENAMES.has(base)) {
    tags.push("dependency");
  }

  const isConfig =
    !DEPENDENCY_BASENAMES.has(base) &&
    (base === "dockerfile" ||
      base.startsWith("dockerfile.") ||
      base.startsWith(".env") ||
      /^docker-compose.*\.(?:ya?ml)$/i.test(base) ||
      /^tsconfig.*\.json$/i.test(base) ||
      /^vite\.config\./i.test(base) ||
      /^application.*\.(?:ya?ml|properties|xml)$/i.test(base) ||
      /\.(?:ya?ml|properties|ini|conf)$/i.test(base));
  if (isConfig) {
    tags.push("config");
  }

  const isTest =
    /(?:^|\/)(?:tests?|__tests__|spec|specs)\//i.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(base) ||
    /^test_[^/]+\.py$/i.test(base) ||
    /tests?\.java$/i.test(base);
  if (isTest) {
    tags.push("test");
  }

  return tags;
}

export type PorcelainEntry = {
  path: string;
  status: GitFileStatusCode;
  staged: boolean;
  unstaged: boolean;
};

export function parsePorcelainStatus(output: string): PorcelainEntry[] {
  const results: PorcelainEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop() || filePath;
    }
    const normalized = normalizeGitPath(filePath);
    if (isIgnoredWorkbenchMetaPath(normalized)) continue;
    let status: GitFileStatusCode = "M";
    if (code === "??") status = "??";
    else if (code.includes("U")) status = "U";
    else if (code.includes("R")) status = "R";
    else if (code.includes("D")) status = "D";
    else if (code.includes("A")) status = "A";
    const staged = code !== "??" && code[0] !== " " && code[0] !== "?";
    const unstaged = code === "??" || (code[1] !== " " && code[1] !== "?");
    results.push({ path: normalized, status, staged, unstaged });
  }
  return results;
}

export function parseNumstat(
  output: string,
): Map<string, { insertions: number; deletions: number; binary: boolean }> {
  const stats = new Map<string, { insertions: number; deletions: number; binary: boolean }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const insRaw = parts[0];
    const delRaw = parts[1];
    const rawPath = parts.slice(2).join("\t");
    const targetPath = normalizeGitPath(
      rawPath.includes(" => ")
        ? rawPath
            .replace(/\{[^{}]* => ([^{}]*)\}/g, "$1")
            .split(" => ")
            .pop() || rawPath
        : rawPath,
    );
    if (isIgnoredWorkbenchMetaPath(targetPath)) continue;
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? 0 : Math.max(0, Number.parseInt(insRaw, 10) || 0);
    const deletions = binary ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0);
    const prev = stats.get(targetPath);
    stats.set(targetPath, {
      insertions: (prev?.insertions ?? 0) + insertions,
      deletions: (prev?.deletions ?? 0) + deletions,
      binary: Boolean(prev?.binary || binary),
    });
  }
  return stats;
}

export function parseNameStatusOutput(output: string): Map<string, GitFileStatusCode> {
  const statusMap = new Map<string, GitFileStatusCode>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] || "M";
    const filePath = normalizeGitPath(parts[parts.length - 1] || "");
    if (isIgnoredWorkbenchMetaPath(filePath)) continue;
    const normalizedStatus: GitFileStatusCode = code.startsWith("R")
      ? "R"
      : code.startsWith("A")
        ? "A"
        : code.startsWith("D")
          ? "D"
          : code.startsWith("U")
            ? "U"
            : "M";
    statusMap.set(filePath, normalizedStatus);
  }
  return statusMap;
}

export function buildUntrackedFileDiff(
  folderPath: string,
  relPath: string,
  maxPatchChars = 6_000,
  maxBytes = 64 * 1024,
): {
  insertions: number;
  binary: boolean;
  patch?: string;
  patchTruncated?: boolean;
  sizeBytes?: number;
} {
  const fullPath = path.join(folderPath, relPath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { insertions: 0, binary: false };
    if (stat.size > maxBytes) {
      return {
        insertions: 0,
        binary: false,
        sizeBytes: stat.size,
        patch: `--- /dev/null\n+++ b/${relPath}\n@@ 新增文件较大（${Math.round(stat.size / 1024)} KB），已省略完整内容 @@`,
        patchTruncated: true,
      };
    }
    const buf = fs.readFileSync(fullPath);
    if (isLikelyBinary(buf)) {
      return {
        insertions: 0,
        binary: true,
        sizeBytes: stat.size,
        patch: `Binary file ${relPath} added`,
      };
    }
    const text = buf.toString("utf8").replace(/\r\n/g, "\n");
    const lines = text === "" ? [] : text.split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const rawPatch = [
      "--- /dev/null",
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
    ].join("\n");
    const truncated = rawPatch.length > maxPatchChars;
    return {
      insertions: lines.length,
      binary: false,
      sizeBytes: stat.size,
      patch: truncated ? `${rawPatch.slice(0, maxPatchChars)}\n…[Diff 已截断]` : rawPatch,
      ...(truncated ? { patchTruncated: true } : {}),
    };
  } catch {
    return { insertions: 0, binary: false };
  }
}

function countUntrackedFileStat(
  folderPath: string,
  relPath: string,
): { insertions: number; binary: boolean } {
  const fullPath = path.join(folderPath, relPath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { insertions: 0, binary: false };
    if (stat.size > MAX_UNTRACKED_BYTES) {
      const fd = fs.openSync(fullPath, "r");
      try {
        const probe = Buffer.alloc(Math.min(stat.size, 4096));
        const bytes = fs.readSync(fd, probe, 0, probe.length, 0);
        return { insertions: 0, binary: isLikelyBinary(probe.subarray(0, bytes)) };
      } finally {
        fs.closeSync(fd);
      }
    }
    const buf = fs.readFileSync(fullPath);
    if (isLikelyBinary(buf)) return { insertions: 0, binary: true };
    const text = buf.toString("utf8").replace(/\r\n/g, "\n");
    const lines = text === "" ? [] : text.split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return { insertions: lines.length, binary: false };
  } catch {
    return { insertions: 0, binary: false };
  }
}

export async function resolveRepoBaseRef(cwd: string, compareBranch?: string): Promise<string> {
  const cleanCompare = (compareBranch || "").trim().replace(/^origin\//, "");
  const candidates = [
    cleanCompare ? `origin/${cleanCompare}` : "",
    cleanCompare,
    "origin/production",
    "production",
    "origin/main",
    "main",
    "origin/master",
    "master",
  ].filter(Boolean);
  const seen = new Set<string>();
  for (const ref of candidates) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const verified = await safeReadGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    if (verified && verified.trim()) return ref;
  }
  return "";
}

function parseAheadCommits(raw: string): GitSummaryCommit[] {
  const commits: GitSummaryCommit[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha = "", shortSha = "", subject = "", author = "", authoredAt = ""] =
      line.split("\x1f");
    if (sha) {
      commits.push({
        sha: sha.trim(),
        shortSha: shortSha.trim() || sha.slice(0, 7),
        subject: subject.trim(),
        author: author.trim(),
        authoredAt: authoredAt.trim(),
      });
    }
  }
  return commits;
}

/** 采集多仓只读 Git 变更元数据摘要（不读取大体积 Patch 正文）。 */
export async function collectWorkspaceGitSummary(
  targets: GitSummaryRepoTarget[],
  scope: GitDiffScope = "working_tree",
): Promise<WorkspaceGitSummaryReport> {
  const repos: GitSummaryRepo[] = [];

  for (const target of targets) {
    const absFolder = path.resolve(target.folderPath);
    if (!target.folderPath || !fs.existsSync(absFolder)) {
      repos.push({
        ...(target.repositoryId ? { repositoryId: target.repositoryId } : {}),
        alias: target.alias,
        folderPath: absFolder,
        branch: "",
        headSha: "",
        baseRef: "",
        mergeBaseSha: "",
        aheadCommits: [],
        files: [],
        insertions: 0,
        deletions: 0,
        newFilesCount: 0,
        available: false,
        unavailableReason: "本机仓库目录不存在",
      });
      continue;
    }

    const inside = await safeReadGit(absFolder, ["rev-parse", "--is-inside-work-tree"]);
    if (inside?.trim() !== "true") {
      repos.push({
        ...(target.repositoryId ? { repositoryId: target.repositoryId } : {}),
        alias: target.alias,
        folderPath: absFolder,
        branch: "",
        headSha: "",
        baseRef: "",
        mergeBaseSha: "",
        aheadCommits: [],
        files: [],
        insertions: 0,
        deletions: 0,
        newFilesCount: 0,
        available: false,
        unavailableReason: "目录不是有效 Git 仓库",
      });
      continue;
    }

    const [branchRaw, headRaw, porcelainRaw, baseRef] = await Promise.all([
      safeReadGit(absFolder, ["rev-parse", "--abbrev-ref", "HEAD"]),
      safeReadGit(absFolder, ["rev-parse", "--verify", "HEAD"]),
      safeReadGit(absFolder, ["status", "--porcelain=v1", "-uall"]),
      resolveRepoBaseRef(absFolder, target.compareBranch),
    ]);

    const branch = (branchRaw || "").trim();
    const headSha = (headRaw || "").trim();
    let mergeBaseSha = "";
    let aheadCommits: GitSummaryCommit[] = [];

    if (baseRef && headSha) {
      const [mbRaw, logRaw] = await Promise.all([
        safeReadGit(absFolder, ["merge-base", baseRef, "HEAD"]),
        safeReadGit(absFolder, [
          "log",
          "--no-merges",
          `-${MAX_AHEAD_COMMITS}`,
          "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI",
          `${baseRef}..HEAD`,
        ]),
      ]);
      mergeBaseSha = (mbRaw || "").trim() || baseRef;
      if (logRaw) aheadCommits = parseAheadCommits(logRaw);
    }

    const diffRef = scope === "vs_base" ? mergeBaseSha || baseRef || headSha : headSha;
    const [numstatRaw, nameStatusRaw] = diffRef
      ? await Promise.all([
          safeReadGit(absFolder, ["diff", "--numstat", diffRef]),
          safeReadGit(absFolder, ["diff", "--name-status", diffRef]),
        ])
      : await Promise.all([
          safeReadGit(absFolder, ["diff", "--numstat"]),
          safeReadGit(absFolder, ["diff", "--name-status"]),
        ]);

    const numstatMap = parseNumstat(numstatRaw || "");
    const statusMap = parseNameStatusOutput(nameStatusRaw || "");
    const porcelainEntries = parsePorcelainStatus(porcelainRaw || "");
    const porcelainByPath = new Map(porcelainEntries.map((item) => [item.path, item]));

    for (const entry of porcelainEntries) {
      if (!statusMap.has(entry.path)) {
        statusMap.set(entry.path, entry.status);
      }
    }
    for (const filePath of numstatMap.keys()) {
      if (!statusMap.has(filePath)) {
        statusMap.set(filePath, "M");
      }
    }

    const sortedPaths = [...statusMap.keys()].sort((a, b) => a.localeCompare(b));
    const files: GitSummaryFile[] = [];
    let repoInsertions = 0;
    let repoDeletions = 0;
    let repoNewFiles = 0;

    for (const filePath of sortedPaths) {
      const status = statusMap.get(filePath) || "M";
      const porcelain = porcelainByPath.get(filePath);
      const stat = numstatMap.get(filePath);
      let insertions = stat?.insertions ?? 0;
      let deletions = stat?.deletions ?? 0;
      let binary = stat?.binary ?? false;

      if (status === "??") {
        const untrackedStat = countUntrackedFileStat(absFolder, filePath);
        insertions = untrackedStat.insertions;
        binary = untrackedStat.binary;
      }

      const isNewFile = status === "??" || status === "A";
      if (isNewFile) repoNewFiles += 1;
      repoInsertions += insertions;
      repoDeletions += deletions;

      files.push({
        path: filePath,
        status,
        insertions,
        deletions,
        binary,
        isNewFile,
        staged: porcelain?.staged ?? false,
        unstaged: porcelain?.unstaged ?? false,
        riskTags: classifyFileRiskTags(filePath),
      });
    }

    repos.push({
      ...(target.repositoryId ? { repositoryId: target.repositoryId } : {}),
      alias: target.alias,
      folderPath: absFolder,
      branch,
      headSha,
      baseRef,
      mergeBaseSha,
      aheadCommits,
      files,
      insertions: repoInsertions,
      deletions: repoDeletions,
      newFilesCount: repoNewFiles,
      available: true,
    });
  }

  const changedRepos = repos.filter((r) => r.files.length > 0).length;
  const changedFiles = repos.reduce((sum, r) => sum + r.files.length, 0);
  const newFiles = repos.reduce((sum, r) => sum + r.newFilesCount, 0);
  const insertions = repos.reduce((sum, r) => sum + r.insertions, 0);
  const deletions = repos.reduce((sum, r) => sum + r.deletions, 0);
  const aheadCommits = repos.reduce((sum, r) => sum + r.aheadCommits.length, 0);

  return {
    scope,
    collectedAt: new Date().toISOString(),
    repos,
    totals: {
      scannedRepos: repos.length,
      changedRepos,
      changedFiles,
      newFiles,
      insertions,
      deletions,
      aheadCommits,
    },
  };
}

/** 按需读取单个文件的 Unified Diff 或未跟踪新文件全文。 */
export async function readWorkspaceFileDiff(
  folderPath: string,
  relPath: string,
  options?: {
    scope?: GitDiffScope;
    compareBranch?: string;
    statusHint?: GitFileStatusCode;
    maxPatchChars?: number;
  },
): Promise<FileDiffContentResult> {
  const normalized = normalizeGitPath(relPath);
  if (
    !normalized ||
    path.isAbsolute(normalized) ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").includes("..")
  ) {
    throw new Error("无效的仓库内文件路径");
  }
  const absFolder = path.resolve(folderPath);
  if (!fs.existsSync(absFolder)) {
    throw new Error("本机仓库目录不存在");
  }
  const scope = options?.scope ?? "working_tree";
  const maxPatchChars = options?.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS;

  const porcelainRaw =
    (await safeReadGit(absFolder, ["status", "--porcelain=v1", "--", normalized])) || "";
  const porcelainEntry = parsePorcelainStatus(porcelainRaw).find(
    (item) => item.path === normalized,
  );
  const effectiveStatus: GitFileStatusCode = porcelainEntry?.status || options?.statusHint || "M";

  if (effectiveStatus === "??") {
    const untracked = buildUntrackedFileDiff(
      absFolder,
      normalized,
      maxPatchChars,
      MAX_UNTRACKED_BYTES,
    );
    return {
      path: normalized,
      status: "??",
      binary: untracked.binary,
      truncated: Boolean(untracked.patchTruncated),
      patch: untracked.patch || "",
      ...(untracked.sizeBytes !== undefined ? { sizeBytes: untracked.sizeBytes } : {}),
    };
  }

  let diffRef = "";
  if (scope === "vs_base") {
    const baseRef = await resolveRepoBaseRef(absFolder, options?.compareBranch);
    if (baseRef) {
      const mb = await safeReadGit(absFolder, ["merge-base", baseRef, "HEAD"]);
      diffRef = (mb || "").trim() || baseRef;
    }
  } else {
    const head = await safeReadGit(absFolder, ["rev-parse", "--verify", "HEAD"]);
    diffRef = (head || "").trim();
  }

  const diffArgs = diffRef
    ? ["diff", "--no-color", "-U3", diffRef, "--", normalized]
    : ["diff", "--no-color", "-U3", "--", normalized];
  const rawPatch = (await safeReadGit(absFolder, diffArgs)) || "";
  const isBinaryPatch = /Binary files .+ differ|GIT binary patch/.test(rawPatch);

  if (!rawPatch.trim() && (effectiveStatus === "A" || options?.statusHint === "A")) {
    const fallback = buildUntrackedFileDiff(
      absFolder,
      normalized,
      maxPatchChars,
      MAX_UNTRACKED_BYTES,
    );
    return {
      path: normalized,
      status: "A",
      binary: fallback.binary,
      truncated: Boolean(fallback.patchTruncated),
      patch: fallback.patch || "",
      ...(fallback.sizeBytes !== undefined ? { sizeBytes: fallback.sizeBytes } : {}),
    };
  }

  const truncated = rawPatch.length > maxPatchChars;
  return {
    path: normalized,
    status: effectiveStatus,
    binary: isBinaryPatch,
    truncated,
    patch: truncated ? `${rawPatch.slice(0, maxPatchChars)}\n…[Diff 已截断]` : rawPatch,
  };
}
