import fs from "node:fs";
import path from "node:path";
import { GitCommandError, runGit } from "../git/commands.ts";
import { selectTargetRepos } from "./grep.ts";
import {
  isBinaryExtension,
  normalizeRelPath,
  resolveSafeRepoFile,
  runWithConcurrency,
  shouldSkipSearchDir,
  validateGitRef,
} from "./repo-locator.ts";
import type {
  CodeSliceOptions,
  CodeSliceResult,
  FindRepoFilesOptions,
  RepoFilesResult,
  SearchableRepo,
} from "./types.ts";

const DEFAULT_SLICE_LINES = 120;
const MAX_SLICE_LINES = 220;
const MAX_SLICE_CHARS = 10_000;
const DEFAULT_MAX_FILES = 60;
const HARD_MAX_FILES = 100;
const MAX_SCAN_FILES = 6_000;

function formatNumberedSlice(
  lines: string[],
  startLine: number,
  endLine: number,
): { content: string; actualEndLine: number; truncated: boolean } {
  const out: string[] = [];
  let chars = 0;
  let actualEndLine = startLine - 1;
  let truncated = false;

  for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
    const rawLine = (lines[lineNo - 1] ?? "").replace(/\r$/, "");
    const formatted = `L${lineNo}: ${rawLine}`;
    if (chars + formatted.length + 1 > MAX_SLICE_CHARS && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(formatted);
    chars += formatted.length + 1;
    actualEndLine = lineNo;
  }

  return {
    content: out.join("\n"),
    actualEndLine: Math.max(startLine, actualEndLine),
    truncated,
  };
}

/**
 * Sandboxed line-range reader for local repository files (supports reading a Git ref without checkout).
 */
export async function readCodeSlice(
  repo: SearchableRepo,
  options: CodeSliceOptions,
): Promise<CodeSliceResult> {
  const normalized = normalizeRelPath(options.path);
  if (!normalized) throw new Error("请提供有效的文件相对路径");
  if (isBinaryExtension(normalized)) {
    throw new Error(`不支持读取二进制文件：${normalized}`);
  }

  const ref = options.ref
    ? validateGitRef(options.ref)
    : repo.isGitRepo
      ? repo.defaultRef || ""
      : "";
  let rawText = "";

  if (ref) {
    if (!repo.isGitRepo) {
      throw new Error(`仓库 ${repo.alias} 不是 Git 仓库，无法按引用 ${ref} 读取`);
    }
    if (repo.subpath) {
      const sub = normalizeRelPath(repo.subpath);
      if (sub && normalized !== sub && !normalized.startsWith(`${sub}/`)) {
        throw new Error(`路径 ${normalized} 超出仓库 ${repo.alias} 允许的子目录 ${sub}`);
      }
    }
    try {
      rawText = await runGit(repo.rootPath, ["show", `${ref}:${normalized}`], {
        timeoutMs: 10_000,
      });
    } catch (error) {
      const msg = error instanceof GitCommandError ? error.message : "读取指定分支文件失败";
      throw new Error(`无法从 ${repo.alias}@${ref} 读取 ${normalized}：${msg}`);
    }
    if (rawText.slice(0, 1024).includes("\0")) {
      throw new Error(`不支持读取二进制文件：${normalized}`);
    }
  } else {
    const target = resolveSafeRepoFile(repo, normalized);
    if (!fs.existsSync(target.absolute) || !fs.statSync(target.absolute).isFile()) {
      throw new Error(`文件不存在：${repo.alias}:${normalized}`);
    }
    const buffer = fs.readFileSync(target.absolute);
    if (buffer.subarray(0, Math.min(buffer.length, 1024)).includes(0)) {
      throw new Error(`不支持读取二进制文件：${normalized}`);
    }
    rawText = buffer.toString("utf8");
  }

  const lines = rawText.split("\n");
  const totalLines = lines.length;
  const startLine = Math.min(
    Math.max(1, Math.floor(Number(options.startLine) || 1)),
    Math.max(1, totalLines),
  );
  const requestedEnd =
    options.endLine !== undefined
      ? Math.floor(Number(options.endLine))
      : startLine + DEFAULT_SLICE_LINES - 1;
  const boundedEnd = Math.min(
    totalLines,
    Math.max(startLine, Math.min(requestedEnd, startLine + MAX_SLICE_LINES - 1)),
  );

  const sliced = formatNumberedSlice(lines, startLine, boundedEnd);
  return {
    repo: repo.alias,
    path: normalized,
    startLine,
    endLine: sliced.actualEndLine,
    totalLines,
    hasMore: sliced.actualEndLine < totalLines,
    content: sliced.content,
    truncated: sliced.truncated || requestedEnd > startLine + MAX_SLICE_LINES - 1,
    ...(ref ? { ref } : {}),
  };
}

function normalizeExtensions(extensions?: string[]): string[] {
  if (!Array.isArray(extensions)) return [];
  return extensions
    .map((item) =>
      String(item || "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
}

function combinePrefix(subpath: string, prefix?: string): string {
  const sub = normalizeRelPath(subpath || "");
  const cleanPrefix = prefix ? normalizeRelPath(prefix) : "";
  if (!sub) return cleanPrefix;
  if (!cleanPrefix) return sub;
  if (cleanPrefix === sub || cleanPrefix.startsWith(`${sub}/`)) return cleanPrefix;
  return `${sub}/${cleanPrefix}`;
}

function walkFilesFallback(
  rootPath: string,
  scopedPrefix: string,
  query: string,
  extensions: string[],
  limit: number,
): { files: string[]; truncated: boolean } {
  const startDir = scopedPrefix ? path.join(rootPath, scopedPrefix) : rootPath;
  if (!fs.existsSync(startDir)) return { files: [], truncated: false };
  const files: string[] = [];
  let truncated = false;
  let visited = 0;
  const queue: Array<{ dir: string; prefix: string }> = [{ dir: startDir, prefix: scopedPrefix }];
  let head = 0;
  while (head < queue.length && visited < MAX_SCAN_FILES) {
    const current = queue[head++]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (shouldSkipSearchDir(entry.name)) continue;
        const prefix = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
        queue.push({ dir: path.join(current.dir, entry.name), prefix });
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      const rel = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
      const lower = rel.toLowerCase();
      if (query && !lower.includes(query)) continue;
      if (extensions.length && !extensions.some((ext) => lower.endsWith(ext))) continue;
      if (files.length >= limit) {
        truncated = true;
        break;
      }
      files.push(rel);
    }
    if (files.length >= limit) break;
  }
  return { files, truncated };
}

export async function findFilesAcrossRepos(
  repos: SearchableRepo[],
  options: FindRepoFilesOptions,
): Promise<RepoFilesResult> {
  const query = String(options.query || "")
    .trim()
    .toLowerCase();
  const extensions = normalizeExtensions(options.extensions);
  if (!query && !extensions.length && !options.pathPrefix) {
    throw new Error("请至少提供 query、extensions 或 path_prefix 之一");
  }
  const explicitRef = options.ref ? validateGitRef(options.ref) : "";
  const maxFiles = Math.min(
    HARD_MAX_FILES,
    Math.max(1, Math.floor(Number(options.maxFiles) || DEFAULT_MAX_FILES)),
  );
  const targets = selectTargetRepos(repos, options.repos);
  const perRepoCap = Math.min(maxFiles, Math.max(15, Math.ceil(maxFiles * 0.7)));

  const perRepo = await runWithConcurrency(targets, 4, async (repo) => {
    const scopedPrefix = combinePrefix(repo.subpath, options.pathPrefix);
    const repoRef = explicitRef || (repo.isGitRepo ? repo.defaultRef || "" : "");
    if (repo.isGitRepo) {
      try {
        const args = repoRef
          ? [
              "ls-tree",
              "-r",
              "--name-only",
              "-z",
              repoRef,
              ...(scopedPrefix ? ["--", scopedPrefix] : []),
            ]
          : ["ls-files", "-z", ...(scopedPrefix ? ["--", scopedPrefix] : [])];
        const stdout = await runGit(repo.rootPath, args, { timeoutMs: 10_000 });
        const matched: string[] = [];
        let truncated = false;
        for (const rawEntry of stdout.split("\0")) {
          const rel = rawEntry.replace(/\\/g, "/");
          if (!rel) continue;
          const lower = rel.toLowerCase();
          if (query && !lower.includes(query)) continue;
          if (extensions.length && !extensions.some((ext) => lower.endsWith(ext))) continue;
          if (matched.length >= perRepoCap) {
            truncated = true;
            break;
          }
          matched.push(rel);
        }
        return { alias: repo.alias, files: matched, truncated };
      } catch {
        // fall back to filesystem walk
      }
    }
    const walked = walkFilesFallback(repo.rootPath, scopedPrefix, query, extensions, perRepoCap);
    return { alias: repo.alias, ...walked };
  });

  const files: Array<{ repo: string; path: string }> = [];
  let truncated = false;
  for (const item of perRepo) {
    if (item.truncated) truncated = true;
    for (const rel of item.files) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      files.push({ repo: item.alias, path: rel });
    }
  }

  return {
    files,
    truncated,
    searchedRepos: targets.map((repo) => repo.alias),
    ...(truncated
      ? { hint: "文件结果已达上限，请指定 repos、path_prefix 或更精确的 query。" }
      : {}),
  };
}
