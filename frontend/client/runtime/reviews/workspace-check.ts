/**
 * 面向 `/check` Skill 的本机多仓只读交付体检引擎。
 * 采集 Workspace 内各挂载仓库相对基线分支的提交记录、净变更文件、未提交改动、
 * 高风险变更信号（DDL/迁移/配置/依赖/契约）与测试文件覆盖统计，并提供单文件真实 Diff 读取。
 * 全程只读执行 Git 命令，兼容 macOS 与 Windows。
 */
import fs from "node:fs";
import path from "node:path";
import { tryGit } from "../git/commands.ts";
import { normalizeRelPath } from "../code-search/repo-locator.ts";

export type CheckRepoTarget = {
  repositoryId: string;
  alias: string;
  folderPath: string;
  branch?: string;
  fromRef?: string;
  compareBranch?: string;
};

export type CheckFileRiskTag = "ddl" | "config" | "dependency" | "contract" | "test";

export type CheckChangedFile = {
  path: string;
  insertions: number;
  deletions: number;
  binary: boolean;
  source: "committed" | "working_tree" | "both" | "untracked";
  riskTags: CheckFileRiskTag[];
};

export type CheckRepoInspection = {
  repositoryId: string;
  alias: string;
  folderPath: string;
  exists: boolean;
  isGitRepo: boolean;
  branch: string;
  headSha: string;
  compareRef: string;
  aheadCommits: Array<{ sha: string; subject: string }>;
  behindBaseCount: number;
  dirtyFiles: Array<{ status: string; path: string }>;
  changedFiles: CheckChangedFile[];
  insertions: number;
  deletions: number;
  riskSummary: {
    ddlFiles: string[];
    configFiles: string[];
    dependencyFiles: string[];
    contractFiles: string[];
    testFiles: string[];
  };
  warning?: string;
};

export type WorkspaceDeliveryInspection = {
  inspectedAt: string;
  totals: {
    repos: number;
    readyRepos: number;
    changedRepos: number;
    changedFiles: number;
    dirtyFiles: number;
    commits: number;
    insertions: number;
    deletions: number;
    ddlFiles: number;
    testFiles: number;
  };
  repos: CheckRepoInspection[];
};

const MAX_COMMITS_PER_REPO = 25;
const MAX_DIFF_CHARS = 10_000;
const MAX_UNTRACKED_BYTES = 48 * 1024;

function normalizeGitPath(raw: string): string {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  return unquoted.replaceAll("\\", "/");
}

export function classifyFileRiskTags(relPath: string): CheckFileRiskTag[] {
  const lower = relPath.toLowerCase();
  const base = path.posix.basename(lower);
  const tags: CheckFileRiskTag[] = [];

  if (
    lower.endsWith(".sql") ||
    lower.includes("/migrations/") ||
    lower.includes("alembic/versions/") ||
    lower.includes("flyway") ||
    lower.includes("liquibase") ||
    /(?:^|\/)ddl[_-]/.test(lower)
  ) {
    tags.push("ddl");
  }

  if (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(lower) ||
    /(?:test|tests|spec)\.(?:java|kt|py|go|rs|ts|tsx|js|jsx|mjs)$/.test(base) ||
    /^test_/.test(base)
  ) {
    tags.push("test");
  }

  if (
    base === "package.json" ||
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "pom.xml" ||
    base === "build.gradle" ||
    base === "build.gradle.kts" ||
    base === "pyproject.toml" ||
    base === "uv.lock" ||
    base === "go.mod" ||
    base === "cargo.toml"
  ) {
    tags.push("dependency");
  }

  if (
    base.startsWith("application") &&
    (lower.endsWith(".yml") || lower.endsWith(".yaml") || lower.endsWith(".properties"))
  ) {
    tags.push("config");
  } else if (
    base.startsWith(".env") ||
    base === "dockerfile" ||
    base.startsWith("docker-compose") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".ini")
  ) {
    if (!tags.includes("dependency")) tags.push("config");
  }

  if (
    lower.endsWith(".proto") ||
    lower.endsWith(".graphql") ||
    lower.endsWith(".avsc") ||
    /(?:controller|router|schema|schemas|dto|vo|api|feign|rpc|client|contract|event|message)/.test(
      base,
    )
  ) {
    if (!tags.includes("test")) tags.push("contract");
  }

  return tags;
}

function parseNumstat(
  output: string,
): Map<string, { insertions: number; deletions: number; binary: boolean }> {
  const map = new Map<string, { insertions: number; deletions: number; binary: boolean }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [insRaw, delRaw, ...pathParts] = parts;
    const rawPath = pathParts.join("\t").trim();
    const renameIdx = rawPath.lastIndexOf(" => ");
    const cleanPath = normalizeGitPath(
      renameIdx >= 0 ? rawPath.slice(renameIdx + 4).replace(/[{}]/g, "") : rawPath,
    );
    if (!cleanPath) continue;
    const binary = insRaw === "-" || delRaw === "-";
    map.set(cleanPath, {
      insertions: binary ? 0 : Number.parseInt(insRaw || "0", 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delRaw || "0", 10) || 0,
      binary,
    });
  }
  return map;
}

function parsePorcelain(output: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2).trim() || "M";
    let filePart = rawLine.slice(3).trim();
    const arrow = filePart.lastIndexOf(" -> ");
    if (arrow >= 0) filePart = filePart.slice(arrow + 4);
    const clean = normalizeGitPath(filePart);
    if (!clean || clean === ".cwm-handoff.md") continue;
    out.push({ status, path: clean });
  }
  return out;
}

async function resolveCompareRef(
  folderPath: string,
  compareBranch?: string,
  fromRef?: string,
): Promise<string> {
  const candidates: string[] = [];
  const push = (ref?: string) => {
    const clean = (ref || "").trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  if (compareBranch) {
    push(compareBranch.startsWith("origin/") ? compareBranch : `origin/${compareBranch}`);
    push(compareBranch);
  }
  if (fromRef) {
    push(fromRef.startsWith("origin/") ? fromRef : `origin/${fromRef}`);
    push(fromRef);
  }
  push("origin/production");
  push("origin/main");
  push("origin/master");
  push("production");
  push("main");
  push("master");

  for (const candidate of candidates) {
    const ok = await tryGit(folderPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${candidate}^{commit}`,
    ]).catch(() => undefined);
    if (ok?.trim()) return candidate;
  }
  return "";
}

async function inspectSingleRepo(target: CheckRepoTarget): Promise<CheckRepoInspection> {
  const emptyRisk = {
    ddlFiles: [] as string[],
    configFiles: [] as string[],
    dependencyFiles: [] as string[],
    contractFiles: [] as string[],
    testFiles: [] as string[],
  };

  if (!target.folderPath || !fs.existsSync(target.folderPath)) {
    return {
      repositoryId: target.repositoryId,
      alias: target.alias,
      folderPath: target.folderPath,
      exists: false,
      isGitRepo: false,
      branch: target.branch || "",
      headSha: "",
      compareRef: "",
      aheadCommits: [],
      behindBaseCount: 0,
      dirtyFiles: [],
      changedFiles: [],
      insertions: 0,
      deletions: 0,
      riskSummary: emptyRisk,
      warning: "仓库目录尚未挂载到当前电脑",
    };
  }

  const inside = await tryGit(target.folderPath, ["rev-parse", "--is-inside-work-tree"]).catch(
    () => undefined,
  );
  if (inside?.trim() !== "true") {
    return {
      repositoryId: target.repositoryId,
      alias: target.alias,
      folderPath: target.folderPath,
      exists: true,
      isGitRepo: false,
      branch: target.branch || "",
      headSha: "",
      compareRef: "",
      aheadCommits: [],
      behindBaseCount: 0,
      dirtyFiles: [],
      changedFiles: [],
      insertions: 0,
      deletions: 0,
      riskSummary: emptyRisk,
      warning: "目录不是有效的 Git 工作树",
    };
  }

  const [branchOut, headShaOut, porcelainOut, compareRef] = await Promise.all([
    tryGit(target.folderPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => undefined),
    tryGit(target.folderPath, ["rev-parse", "--short=7", "HEAD"]).catch(() => undefined),
    tryGit(target.folderPath, ["status", "--porcelain"]).catch(() => undefined),
    resolveCompareRef(target.folderPath, target.compareBranch, target.fromRef),
  ]);

  const branch = branchOut?.trim() || target.branch || "";
  const headSha = headShaOut?.trim() || "";
  const dirtyFiles = parsePorcelain(porcelainOut || "");

  let aheadCommits: Array<{ sha: string; subject: string }> = [];
  let behindBaseCount = 0;
  let committedStats = new Map<
    string,
    { insertions: number; deletions: number; binary: boolean }
  >();

  if (compareRef) {
    const [logOut, behindOut, committedNumstatOut] = await Promise.all([
      tryGit(target.folderPath, [
        "log",
        `--max-count=${MAX_COMMITS_PER_REPO}`,
        "--format=%h\t%s",
        `${compareRef}..HEAD`,
      ]).catch(() => undefined),
      tryGit(target.folderPath, ["rev-list", "--count", `HEAD..${compareRef}`]).catch(
        () => undefined,
      ),
      tryGit(target.folderPath, ["diff", "--numstat", `${compareRef}...HEAD`]).catch(
        () => undefined,
      ),
    ]);
    aheadCommits = (logOut || "")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf("\t");
        return idx >= 0
          ? { sha: line.slice(0, idx).trim(), subject: line.slice(idx + 1).trim() }
          : { sha: line.trim(), subject: "" };
      });
    behindBaseCount = Number.parseInt((behindOut || "0").trim(), 10) || 0;
    committedStats = parseNumstat(committedNumstatOut || "");
  }

  const workingNumstatOut = await tryGit(target.folderPath, ["diff", "--numstat", "HEAD"]).catch(
    () => undefined,
  );
  const workingStats = parseNumstat(workingNumstatOut || "");

  const merged = new Map<string, CheckChangedFile>();
  for (const [filePath, stat] of committedStats.entries()) {
    if (filePath === ".cwm-handoff.md") continue;
    merged.set(filePath, {
      path: filePath,
      insertions: stat.insertions,
      deletions: stat.deletions,
      binary: stat.binary,
      source: "committed",
      riskTags: classifyFileRiskTags(filePath),
    });
  }
  for (const [filePath, stat] of workingStats.entries()) {
    if (filePath === ".cwm-handoff.md") continue;
    const prev = merged.get(filePath);
    if (prev) {
      prev.insertions += stat.insertions;
      prev.deletions += stat.deletions;
      prev.binary = prev.binary || stat.binary;
      prev.source = "both";
    } else {
      merged.set(filePath, {
        path: filePath,
        insertions: stat.insertions,
        deletions: stat.deletions,
        binary: stat.binary,
        source: "working_tree",
        riskTags: classifyFileRiskTags(filePath),
      });
    }
  }
  for (const dirty of dirtyFiles) {
    if (dirty.status === "??" && !merged.has(dirty.path)) {
      let lineCount = 0;
      try {
        const abs = path.join(target.folderPath, dirty.path);
        const st = fs.statSync(abs);
        if (st.isFile() && st.size <= MAX_UNTRACKED_BYTES) {
          lineCount = fs.readFileSync(abs, "utf8").split(/\r?\n/).length;
        }
      } catch {
        lineCount = 0;
      }
      merged.set(dirty.path, {
        path: dirty.path,
        insertions: lineCount,
        deletions: 0,
        binary: false,
        source: "untracked",
        riskTags: classifyFileRiskTags(dirty.path),
      });
    }
  }

  const changedFiles = [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
  let insertions = 0;
  let deletions = 0;
  const riskSummary = {
    ddlFiles: [] as string[],
    configFiles: [] as string[],
    dependencyFiles: [] as string[],
    contractFiles: [] as string[],
    testFiles: [] as string[],
  };
  for (const item of changedFiles) {
    insertions += item.insertions;
    deletions += item.deletions;
    if (item.riskTags.includes("ddl")) riskSummary.ddlFiles.push(item.path);
    if (item.riskTags.includes("config")) riskSummary.configFiles.push(item.path);
    if (item.riskTags.includes("dependency")) riskSummary.dependencyFiles.push(item.path);
    if (item.riskTags.includes("contract")) riskSummary.contractFiles.push(item.path);
    if (item.riskTags.includes("test")) riskSummary.testFiles.push(item.path);
  }

  return {
    repositoryId: target.repositoryId,
    alias: target.alias,
    folderPath: target.folderPath,
    exists: true,
    isGitRepo: true,
    branch,
    headSha,
    compareRef,
    aheadCommits,
    behindBaseCount,
    dirtyFiles,
    changedFiles,
    insertions,
    deletions,
    riskSummary,
    ...(!compareRef ? { warning: "未找到可用基线分支，仅展示当前工作树未提交改动" } : {}),
  };
}

export async function inspectWorkspaceDelivery(
  targets: CheckRepoTarget[],
): Promise<WorkspaceDeliveryInspection> {
  const repos = await Promise.all(targets.map((target) => inspectSingleRepo(target)));
  const totals = {
    repos: repos.length,
    readyRepos: repos.filter((r) => r.exists && r.isGitRepo).length,
    changedRepos: repos.filter((r) => r.changedFiles.length > 0 || r.aheadCommits.length > 0)
      .length,
    changedFiles: repos.reduce((sum, r) => sum + r.changedFiles.length, 0),
    dirtyFiles: repos.reduce((sum, r) => sum + r.dirtyFiles.length, 0),
    commits: repos.reduce((sum, r) => sum + r.aheadCommits.length, 0),
    insertions: repos.reduce((sum, r) => sum + r.insertions, 0),
    deletions: repos.reduce((sum, r) => sum + r.deletions, 0),
    ddlFiles: repos.reduce((sum, r) => sum + r.riskSummary.ddlFiles.length, 0),
    testFiles: repos.reduce((sum, r) => sum + r.riskSummary.testFiles.length, 0),
  };
  return {
    inspectedAt: new Date().toISOString(),
    totals,
    repos,
  };
}

export async function readWorkspaceFileDiff(options: {
  folderPath: string;
  filePath: string;
  compareRef?: string;
}): Promise<{ path: string; diff: string; truncated: boolean; source: string }> {
  const normalized = normalizeRelPath(options.filePath);
  if (!normalized) throw new Error("请提供有效的文件相对路径");

  // Prefer comparing compareRef against current working tree (captures both committed & uncommitted changes)
  let rawDiff = "";
  let source = "working_tree";
  if (options.compareRef) {
    const mergeBase = await tryGit(options.folderPath, [
      "merge-base",
      options.compareRef,
      "HEAD",
    ]).catch(() => undefined);
    const baseSpec = mergeBase?.trim() || options.compareRef;
    const combined = await tryGit(options.folderPath, [
      "diff",
      "--no-color",
      "-U3",
      baseSpec,
      "--",
      normalized,
    ]).catch(() => undefined);
    if (combined?.trim()) {
      rawDiff = combined;
      source = `diff_from_${options.compareRef}`;
    }
  }

  if (!rawDiff) {
    const wt = await tryGit(options.folderPath, [
      "diff",
      "--no-color",
      "-U3",
      "HEAD",
      "--",
      normalized,
    ]).catch(() => undefined);
    if (wt?.trim()) {
      rawDiff = wt;
      source = "working_tree";
    }
  }

  if (!rawDiff) {
    const abs = path.join(options.folderPath, normalized);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const buf = fs.readFileSync(abs);
      if (buf.subarray(0, Math.min(buf.length, 1024)).includes(0)) {
        return { path: normalized, diff: "[二进制文件]", truncated: false, source: "untracked" };
      }
      const text = buf.subarray(0, MAX_UNTRACKED_BYTES).toString("utf8");
      rawDiff = text
        .split(/\r?\n/)
        .map((line, idx) => `+L${idx + 1}: ${line}`)
        .join("\n");
      source = "untracked_file";
    }
  }

  if (!rawDiff) {
    return {
      path: normalized,
      diff: "该文件相对基线与当前工作树无文本差异。",
      truncated: false,
      source: "none",
    };
  }

  const truncated = rawDiff.length > MAX_DIFF_CHARS;
  return {
    path: normalized,
    diff: truncated
      ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n…（Diff 已截断，可用 read_code_slice 精读完整上下文）`
      : rawDiff,
    truncated,
    source,
  };
}
