import fs from "node:fs";
import path from "node:path";
import { tryGit } from "../git/commands.ts";
import { fetchOriginBranchCommit } from "../git/commits.ts";
import type {
  MissingRepo,
  RepoCatalogEntry,
  RepoProfileDigest,
  SearchableRepo,
  WorkspaceRepoMount,
} from "./types.ts";

const ORIGIN_REFRESH_TTL_MS = 30_000;
const ORIGIN_REFRESH_TIMEOUT_MS = 15_000;
const originRefreshTimestamps = new Map<string, number>();

export const CODE_SEARCH_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "build",
  "dist",
  "out",
  "coverage",
  "vendor",
  "__pycache__",
  "venv",
  ".venv",
  "env",
  "bin",
  "obj",
  ".gradle",
  ".idea",
  ".vscode",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".cache",
  ".svelte-kit",
  ".umi",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  "Pods",
  "DerivedData",
  "tmp",
  "temp",
  "logs",
]);

export const CODE_SEARCH_BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".svgz",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".7z",
  ".rar",
  ".jar",
  ".war",
  ".ear",
  ".class",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".pyc",
  ".pyo",
  ".sqlite",
  ".db",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
]);

const SAFE_REF_PATTERN = /^[A-Za-z0-9._/@^{}~-]+$/;

export function shouldSkipSearchDir(name: string): boolean {
  return CODE_SEARCH_IGNORE_DIRS.has(name) || (name.startsWith(".") && name !== ".");
}

export function isBinaryExtension(filePath: string): boolean {
  return CODE_SEARCH_BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function normalizeRelPath(value: string): string {
  const cleaned = value
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.some((seg) => seg === "..")) {
    throw new Error(`路径不能包含上级目录跳转：${value}`);
  }
  return parts.join("/");
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("-") || trimmed.includes("..") || !SAFE_REF_PATTERN.test(trimmed)) {
    throw new Error(`无效的 Git 引用：${ref}`);
  }
  return trimmed;
}

export function isPathInside(rootDir: string, targetPath: string): boolean {
  const resolvedRoot =
    process.platform === "win32" ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const resolvedTarget =
    process.platform === "win32"
      ? path.resolve(targetPath).toLowerCase()
      : path.resolve(targetPath);
  if (resolvedTarget === resolvedRoot) return true;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export function resolveSafeRepoFile(
  repo: Pick<SearchableRepo, "rootPath" | "subpath" | "alias">,
  rawRelativePath: string,
): { absolute: string; relative: string } {
  const normalized = normalizeRelPath(rawRelativePath);
  if (!normalized) throw new Error("文件路径不能为空");
  if (repo.subpath) {
    const sub = normalizeRelPath(repo.subpath);
    if (sub && normalized !== sub && !normalized.startsWith(`${sub}/`)) {
      throw new Error(`路径 ${normalized} 超出仓库 ${repo.alias} 允许的子目录 ${sub}`);
    }
  }
  const rootReal = fs.realpathSync(repo.rootPath);
  const absolute = path.resolve(rootReal, normalized);
  if (!isPathInside(rootReal, absolute)) {
    throw new Error(`路径越界：${rawRelativePath}`);
  }
  if (fs.existsSync(absolute)) {
    const targetReal = fs.realpathSync(absolute);
    if (!isPathInside(rootReal, targetReal)) {
      throw new Error(`路径经符号链接越界：${rawRelativePath}`);
    }
  }
  return { absolute, relative: normalized };
}

function stringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = String(item || "").trim();
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

export function parseRepoProfileDigest(rawJson?: string): RepoProfileDigest | null {
  if (!rawJson || !rawJson.trim()) return null;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawJson) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const domain = typeof parsed.domain === "string" ? parsed.domain.trim() : "";
  const role = typeof parsed.role === "string" ? parsed.role.trim() : "unknown";
  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  const hints = (parsed.matchHints || {}) as { strong?: unknown; weak?: unknown };
  const techStack = (parsed.techStack || {}) as { items?: unknown };
  const entitiesObj = (parsed.entities || {}) as { items?: unknown };
  const entityNames = Array.isArray(entitiesObj.items)
    ? entitiesObj.items
        .map((item) =>
          item && typeof item === "object" && "name" in item
            ? String((item as { name?: unknown }).name || "").trim()
            : "",
        )
        .filter(Boolean)
        .slice(0, 25)
    : [];
  const matchTerms = stringList(parsed.matchTerms, 30);
  const strong = stringList(hints.strong, 20);
  const weak = stringList(hints.weak, 20);
  if (!domain && !summary && !matchTerms.length && !strong.length && !entityNames.length) {
    return null;
  }
  return {
    domain,
    role,
    summary,
    matchTerms,
    matchHints: { strong, weak },
    techStack: stringList(techStack.items, 12),
    entities: entityNames,
  };
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  const workers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => runWorker()));
  return results;
}

function existingDirectory(candidate?: string): string {
  if (!candidate || !candidate.trim()) return "";
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return fs.realpathSync(candidate);
    }
  } catch {
    return "";
  }
  return "";
}

export async function locateSearchableRepos(input: {
  repositories: RepoCatalogEntry[];
  repositoryPaths: Record<string, string>;
  localRoot?: string;
  workspaceMounts?: WorkspaceRepoMount[];
  refreshOrigin?: boolean;
  refreshRepoIds?: string[];
}): Promise<{ readyRepos: SearchableRepo[]; missingRepos: MissingRepo[] }> {
  const mountByRepoId = new Map<string, WorkspaceRepoMount>();
  for (const mount of input.workspaceMounts ?? []) {
    if (mount.repositoryId && mount.directory) {
      mountByRepoId.set(mount.repositoryId, mount);
    }
  }
  const refreshIdSet = new Set(
    (input.refreshRepoIds ?? []).map((id) => String(id || "").trim()).filter(Boolean),
  );

  const readyRepos: SearchableRepo[] = [];
  const missingRepos: MissingRepo[] = [];

  await runWithConcurrency(input.repositories, 4, async (repo) => {
    const profile = parseRepoProfileDigest(repo.aiSummaryJson);
    const wsMount = mountByRepoId.get(repo.id);
    const wsDir = existingDirectory(wsMount?.directory);
    const registeredDir = existingDirectory(input.repositoryPaths[repo.id]);
    const fallbackReposDir = input.localRoot
      ? existingDirectory(path.join(input.localRoot, "repos", repo.alias)) ||
        existingDirectory(path.join(input.localRoot, ".repos", repo.alias))
      : "";

    const rootPath = wsDir || registeredDir || fallbackReposDir;
    if (!rootPath) {
      missingRepos.push({
        id: repo.id,
        alias: repo.alias,
        reason: "尚未克隆到当前电脑",
        profile,
      });
      return;
    }

    let subpath = "";
    try {
      subpath = normalizeRelPath(repo.subpath || "");
    } catch {
      subpath = "";
    }
    if (subpath) {
      const subDir = existingDirectory(path.join(rootPath, subpath));
      if (!subDir || !isPathInside(rootPath, subDir)) {
        missingRepos.push({
          id: repo.id,
          alias: repo.alias,
          reason: `配置的子目录不存在：${subpath}`,
          profile,
        });
        return;
      }
    }

    const compareBranch = (repo.commitCompareBranch || "production").trim() || "production";
    const source: "workspace" | "repository" = wsDir ? "workspace" : "repository";
    const inside = await tryGit(rootPath, ["rev-parse", "--is-inside-work-tree"]).catch(
      () => undefined,
    );
    const isGitRepo = inside?.trim() === "true";
    let branch = wsMount?.branch || "";
    let headSha = "";
    let defaultRef = "";
    let isShallow = false;

    if (isGitRepo) {
      const [branchOut, shaOut, shallowOut] = await Promise.all([
        tryGit(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => undefined),
        tryGit(rootPath, ["rev-parse", "--short=7", "HEAD"]).catch(() => undefined),
        tryGit(rootPath, ["rev-parse", "--is-shallow-repository"]).catch(() => undefined),
      ]);
      if (branchOut?.trim()) branch = branchOut.trim();
      if (shaOut?.trim()) headSha = shaOut.trim();
      isShallow = shallowOut?.trim() === "true";

      // Source repositories are shared bare-like bases for worktrees: their working tree HEAD
      // often lags behind `origin/<compareBranch>` or sits on another branch. Prefer reading
      // `origin/<compareBranch>` directly via Git plumbing (zero mutation to working tree),
      // while workspace mounts always read the active working tree.
      if (source === "repository") {
        const shouldRefresh = Boolean(input.refreshOrigin || refreshIdSet.has(repo.id));
        if (shouldRefresh) {
          const remotesOut = await tryGit(rootPath, ["remote"]).catch(() => undefined);
          const hasOrigin = Boolean(remotesOut?.split(/\r?\n/).includes("origin"));
          if (hasOrigin) {
            const cacheKey = `${rootPath}::${compareBranch}`;
            const lastAt = originRefreshTimestamps.get(cacheKey) ?? 0;
            if (Date.now() - lastAt >= ORIGIN_REFRESH_TTL_MS) {
              originRefreshTimestamps.set(cacheKey, Date.now());
              await fetchOriginBranchCommit(
                rootPath,
                compareBranch,
                ORIGIN_REFRESH_TIMEOUT_MS,
              ).catch(() => undefined);
            }
          }
        }
        const remoteRef = compareBranch.startsWith("origin/")
          ? compareBranch
          : `origin/${compareBranch}`;
        const remoteSha = await tryGit(rootPath, [
          "rev-parse",
          "--verify",
          "--short=7",
          "--end-of-options",
          `${remoteRef}^{commit}`,
        ]).catch(() => undefined);
        if (remoteSha?.trim()) {
          defaultRef = remoteRef;
          branch = remoteRef;
          headSha = remoteSha.trim();
        }
      }
    }

    readyRepos.push({
      id: repo.id,
      alias: repo.alias,
      rootPath,
      subpath,
      source,
      branch,
      headSha,
      compareBranch,
      ...(defaultRef ? { defaultRef } : {}),
      ...(isShallow ? { isShallow: true } : {}),
      isGitRepo,
      profile,
    });
  });

  readyRepos.sort((a, b) => a.alias.localeCompare(b.alias));
  missingRepos.sort((a, b) => a.alias.localeCompare(b.alias));
  return { readyRepos, missingRepos };
}
