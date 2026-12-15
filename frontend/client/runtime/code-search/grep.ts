import fs from "node:fs";
import path from "node:path";
import { GitCommandError, runGit, tryGit } from "../git/commands.ts";
import {
  isBinaryExtension,
  normalizeRelPath,
  resolveSafeRepoFile,
  runWithConcurrency,
  shouldSkipSearchDir,
  validateGitRef,
} from "./repo-locator.ts";
import type { CodeMatch, CodeSearchOptions, CodeSearchResult, SearchableRepo } from "./types.ts";

const DEFAULT_MAX_MATCHES = 40;
const HARD_MAX_MATCHES = 80;
const DEFAULT_MAX_PER_FILE = 3;
const HARD_MAX_PER_FILE = 8;
const MAX_LINE_TEXT_CHARS = 260;
const PER_REPO_TIMEOUT_MS = 15_000;
const GREP_CONCURRENCY = 4;
const MAX_FALLBACK_FILES = 4_000;
const MAX_FALLBACK_FILE_BYTES = 512 * 1024;

function clipLine(value: string): string {
  const clean = value.replace(/\r$/, "");
  return clean.length > MAX_LINE_TEXT_CHARS ? clean.slice(0, MAX_LINE_TEXT_CHARS) + "…" : clean;
}

function normalizeExtensions(extensions?: string[]): string[] {
  if (!Array.isArray(extensions)) return [];
  const out: string[] = [];
  for (const raw of extensions) {
    const clean = String(raw || "")
      .trim()
      .toLowerCase();
    if (!clean) continue;
    const ext = clean.startsWith(".") ? clean : `.${clean}`;
    if (/^\.[a-z0-9_-]{1,16}$/.test(ext) && !out.includes(ext)) {
      out.push(ext);
    }
  }
  return out;
}

function combinePathPrefix(subpath: string, pathPrefix?: string): string {
  const sub = normalizeRelPath(subpath || "");
  const prefix = pathPrefix ? normalizeRelPath(pathPrefix) : "";
  if (!sub) return prefix;
  if (!prefix) return sub;
  if (prefix === sub || prefix.startsWith(`${sub}/`)) return prefix;
  return `${sub}/${prefix}`;
}

function buildGitPathspecs(scopedPrefix: string, extensions: string[]): string[] {
  if (!extensions.length) {
    return scopedPrefix ? [scopedPrefix] : [];
  }
  const base = scopedPrefix ? `${scopedPrefix}/` : "";
  return extensions.map((ext) => `:(glob)${base}**/*${ext}`);
}

function shouldSkipMatchedPath(relPath: string): boolean {
  if (isBinaryExtension(relPath)) return true;
  const parts = relPath.split("/");
  for (let idx = 0; idx < parts.length - 1; idx += 1) {
    if (shouldSkipSearchDir(parts[idx]!)) return true;
  }
  return false;
}

function parseGitGrepNullOutput(
  stdout: string,
  repoAlias: string,
  ref: string,
  maxPerFile: number,
  maxRepoMatches: number,
): { matches: CodeMatch[]; fileCount: number; truncated: boolean } {
  const matches: CodeMatch[] = [];
  const perFileCount = new Map<string, number>();
  const refPrefix = ref ? `${ref}:` : "";
  let truncated = false;

  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    const firstNull = rawLine.indexOf("\0");
    if (firstNull <= 0) continue;
    const secondNull = rawLine.indexOf("\0", firstNull + 1);
    if (secondNull <= firstNull) continue;

    let filePart = rawLine.slice(0, firstNull);
    if (refPrefix && filePart.startsWith(refPrefix)) {
      filePart = filePart.slice(refPrefix.length);
    }
    const relPath = filePart.replace(/\\/g, "/");
    if (!relPath || shouldSkipMatchedPath(relPath)) continue;

    const lineNum = Number(rawLine.slice(firstNull + 1, secondNull));
    if (!Number.isInteger(lineNum) || lineNum <= 0) continue;

    const count = perFileCount.get(relPath) ?? 0;
    perFileCount.set(relPath, count + 1);
    if (count >= maxPerFile) {
      truncated = true;
      continue;
    }
    if (matches.length >= maxRepoMatches) {
      truncated = true;
      continue;
    }
    const text = clipLine(rawLine.slice(secondNull + 1));
    matches.push({
      repo: repoAlias,
      path: relPath,
      line: lineNum,
      text,
    });
  }

  return {
    matches,
    fileCount: perFileCount.size,
    truncated,
  };
}

function buildFallbackMatcher(
  query: string,
  fixedString: boolean,
  caseSensitive: boolean,
): (line: string) => boolean {
  if (fixedString) {
    const needle = caseSensitive ? query : query.toLowerCase();
    return (line: string) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }
  try {
    const regex = new RegExp(query, caseSensitive ? "" : "i");
    return (line: string) => regex.test(line);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "无效正则表达式";
    throw new Error(`检索正则表达式无效：${msg}`);
  }
}

function searchNonGitRepo(
  repo: SearchableRepo,
  options: {
    query: string;
    scopedPrefix: string;
    extensions: string[];
    fixedString: boolean;
    caseSensitive: boolean;
    contextLines: number;
    maxPerFile: number;
    maxRepoMatches: number;
  },
): { matches: CodeMatch[]; fileCount: number; truncated: boolean } {
  const matcher = buildFallbackMatcher(options.query, options.fixedString, options.caseSensitive);
  const startDir = options.scopedPrefix
    ? path.join(repo.rootPath, options.scopedPrefix)
    : repo.rootPath;
  if (!fs.existsSync(startDir)) {
    return { matches: [], fileCount: 0, truncated: false };
  }

  const matches: CodeMatch[] = [];
  const matchedFiles = new Set<string>();
  let truncated = false;
  let visited = 0;

  const queue: Array<{ dir: string; prefix: string }> = [
    { dir: startDir, prefix: options.scopedPrefix },
  ];
  let head = 0;

  while (head < queue.length && visited < MAX_FALLBACK_FILES) {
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
        const nextPrefix = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
        queue.push({ dir: path.join(current.dir, entry.name), prefix: nextPrefix });
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > MAX_FALLBACK_FILES) {
        truncated = true;
        break;
      }
      const relPath = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
      if (isBinaryExtension(relPath)) continue;
      if (
        options.extensions.length &&
        !options.extensions.some((ext) => relPath.toLowerCase().endsWith(ext))
      ) {
        continue;
      }

      const fullPath = path.join(current.dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size > MAX_FALLBACK_FILE_BYTES) continue;

      let raw: Buffer;
      try {
        raw = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      if (raw.subarray(0, Math.min(raw.length, 1024)).includes(0)) continue;

      const lines = raw.toString("utf8").split("\n");
      let fileMatches = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i]!;
        if (!matcher(lineText)) continue;
        matchedFiles.add(relPath);
        if (fileMatches >= options.maxPerFile) {
          truncated = true;
          break;
        }
        if (matches.length >= options.maxRepoMatches) {
          truncated = true;
          break;
        }
        fileMatches += 1;
        const item: CodeMatch = {
          repo: repo.alias,
          path: relPath,
          line: i + 1,
          text: clipLine(lineText),
        };
        if (options.contextLines > 0) {
          const beforeStart = Math.max(0, i - options.contextLines);
          const afterEnd = Math.min(lines.length, i + 1 + options.contextLines);
          item.contextBefore = lines.slice(beforeStart, i).map(clipLine);
          item.contextAfter = lines.slice(i + 1, afterEnd).map(clipLine);
        }
        matches.push(item);
      }
      if (matches.length >= options.maxRepoMatches) {
        truncated = true;
        break;
      }
    }
    if (matches.length >= options.maxRepoMatches) break;
  }

  return { matches, fileCount: matchedFiles.size, truncated };
}

async function loadLinesForContext(
  repo: SearchableRepo,
  relPath: string,
  ref: string,
  cache: Map<string, string[] | null>,
): Promise<string[] | null> {
  const key = `${repo.alias}:${ref}:${relPath}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  let lines: string[] | null = null;
  try {
    if (ref && repo.isGitRepo) {
      const content = await runGit(repo.rootPath, ["show", `${ref}:${relPath}`], {
        timeoutMs: 8_000,
      });
      lines = content.split("\n");
    } else {
      const resolved = resolveSafeRepoFile(repo, relPath);
      const raw = fs.readFileSync(resolved.absolute);
      if (!raw.subarray(0, Math.min(raw.length, 1024)).includes(0)) {
        lines = raw.toString("utf8").split("\n");
      }
    }
  } catch {
    lines = null;
  }
  cache.set(key, lines);
  return lines;
}

async function attachContextLines(
  reposByAlias: Map<string, SearchableRepo>,
  matches: CodeMatch[],
  contextLines: number,
  explicitRef: string,
): Promise<void> {
  if (contextLines <= 0 || !matches.length) return;
  const cache = new Map<string, string[] | null>();
  for (const match of matches) {
    if (match.contextBefore && match.contextAfter) continue;
    const repo = reposByAlias.get(match.repo);
    if (!repo) continue;
    const repoRef = explicitRef || (repo.isGitRepo ? repo.defaultRef || "" : "");
    const lines = await loadLinesForContext(repo, match.path, repoRef, cache);
    if (!lines) continue;
    const idx = match.line - 1;
    if (idx < 0 || idx >= lines.length) continue;
    match.contextBefore = lines.slice(Math.max(0, idx - contextLines), idx).map(clipLine);
    match.contextAfter = lines
      .slice(idx + 1, Math.min(lines.length, idx + 1 + contextLines))
      .map(clipLine);
  }
}

export function selectTargetRepos(
  allRepos: SearchableRepo[],
  requested?: string[],
): SearchableRepo[] {
  if (!requested || !requested.length) return allRepos;
  const needles = new Set(
    requested
      .map((item) =>
        String(item || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  if (!needles.size) return allRepos;
  return allRepos.filter(
    (repo) => needles.has(repo.alias.toLowerCase()) || needles.has(repo.id.toLowerCase()),
  );
}

/**
 * Cross-platform code search across local repositories.
 * Uses `git grep -n -I -z` via `runGit()` as the deterministic macOS/Windows baseline,
 * with a bounded Node filesystem fallback for non-Git directories.
 */
export async function searchCodeAcrossRepos(
  repos: SearchableRepo[],
  options: CodeSearchOptions,
): Promise<CodeSearchResult> {
  const query = String(options.query || "").trim();
  if (!query) throw new Error("请提供检索关键词或正则表达式 query");
  if (query.length > 240) throw new Error("检索表达式 query 过长（上限 240 字符）");

  const explicitRef = options.ref ? validateGitRef(options.ref) : "";
  const extensions = normalizeExtensions(options.extensions);
  const caseSensitive = Boolean(options.caseSensitive);
  const fixedString = Boolean(options.fixedString);
  const contextLines = Math.min(2, Math.max(0, Math.floor(Number(options.contextLines) || 0)));
  const maxMatches = Math.min(
    HARD_MAX_MATCHES,
    Math.max(1, Math.floor(Number(options.maxMatches) || DEFAULT_MAX_MATCHES)),
  );
  const maxPerFile = Math.min(
    HARD_MAX_PER_FILE,
    Math.max(1, Math.floor(Number(options.maxPerFile) || DEFAULT_MAX_PER_FILE)),
  );

  const targets = selectTargetRepos(repos, options.repos);
  if (!targets.length) {
    return {
      matches: [],
      totalReturned: 0,
      matchedFileCount: 0,
      searchedRepos: [],
      truncated: false,
      timedOutRepos: [],
      fallbackRepos: [],
      hint: options.repos?.length
        ? `指定的仓库不在本机可检索列表中：${options.repos.join("、")}`
        : "当前没有可检索的本机仓库",
    };
  }

  const maxRepoMatches = Math.min(maxMatches, Math.max(12, Math.ceil(maxMatches * 0.75)));
  const perRepoResults = await runWithConcurrency(targets, GREP_CONCURRENCY, async (repo) => {
    const scopedPrefix = combinePathPrefix(repo.subpath, options.pathPrefix);
    const repoRef = explicitRef || (repo.isGitRepo ? repo.defaultRef || "" : "");
    if (!repo.isGitRepo) {
      if (explicitRef) {
        return {
          alias: repo.alias,
          matches: [] as CodeMatch[],
          fileCount: 0,
          truncated: false,
          timedOut: false,
          fallback: false,
          missingRef: true,
        };
      }
      const res = searchNonGitRepo(repo, {
        query,
        scopedPrefix,
        extensions,
        fixedString,
        caseSensitive,
        contextLines,
        maxPerFile,
        maxRepoMatches,
      });
      return {
        alias: repo.alias,
        ...res,
        timedOut: false,
        fallback: true,
        missingRef: false,
      };
    }

    if (repoRef) {
      const valid = await tryGit(repo.rootPath, [
        "rev-parse",
        "--verify",
        "--quiet",
        repoRef,
      ]).catch(() => undefined);
      if (!valid) {
        return {
          alias: repo.alias,
          matches: [] as CodeMatch[],
          fileCount: 0,
          truncated: false,
          timedOut: false,
          fallback: false,
          missingRef: true,
        };
      }
    }

    const args = [
      "grep",
      "-n",
      "-I",
      "-z",
      "--no-color",
      "--full-name",
      ...(caseSensitive ? [] : ["-i"]),
      fixedString ? "-F" : "-E",
      "--max-count",
      String(maxPerFile + 2),
      "-e",
      query,
      ...(repoRef ? [repoRef] : []),
    ];
    const pathspecs = buildGitPathspecs(scopedPrefix, extensions);
    if (pathspecs.length) {
      args.push("--", ...pathspecs);
    }

    try {
      const stdout = await runGit(repo.rootPath, args, { timeoutMs: PER_REPO_TIMEOUT_MS });
      const parsed = parseGitGrepNullOutput(
        stdout,
        repo.alias,
        repoRef,
        maxPerFile,
        maxRepoMatches,
      );
      return {
        alias: repo.alias,
        ...parsed,
        timedOut: false,
        fallback: false,
        missingRef: false,
      };
    } catch (error) {
      if (error instanceof GitCommandError) {
        // git grep exits with code 1 when no matches are found.
        if (error.exitCode === 1) {
          return {
            alias: repo.alias,
            matches: [] as CodeMatch[],
            fileCount: 0,
            truncated: false,
            timedOut: false,
            fallback: false,
            missingRef: false,
          };
        }
        if (error.message.includes("超时")) {
          return {
            alias: repo.alias,
            matches: [] as CodeMatch[],
            fileCount: 0,
            truncated: true,
            timedOut: true,
            fallback: false,
            missingRef: false,
          };
        }
        if (error.message.includes("输出超过限制")) {
          return {
            alias: repo.alias,
            matches: [] as CodeMatch[],
            fileCount: 0,
            truncated: true,
            timedOut: false,
            fallback: false,
            missingRef: false,
          };
        }
        throw new Error(`仓库 ${repo.alias} 检索失败：${error.message}`);
      }
      throw error;
    }
  });

  const allMatches: CodeMatch[] = [];
  let matchedFileCount = 0;
  let truncated = false;
  const timedOutRepos: string[] = [];
  const fallbackRepos: string[] = [];
  const missingRefRepos: string[] = [];

  for (const item of perRepoResults) {
    matchedFileCount += item.fileCount;
    if (item.truncated) truncated = true;
    if (item.timedOut) timedOutRepos.push(item.alias);
    if (item.fallback) fallbackRepos.push(item.alias);
    if (item.missingRef) missingRefRepos.push(item.alias);
    for (const match of item.matches) {
      if (allMatches.length >= maxMatches) {
        truncated = true;
        break;
      }
      allMatches.push(match);
    }
  }

  if (contextLines > 0 && allMatches.length > 0) {
    const repoMap = new Map(targets.map((repo) => [repo.alias, repo]));
    await attachContextLines(repoMap, allMatches, contextLines, explicitRef);
  }

  const hints: string[] = [];
  if (truncated) {
    hints.push("结果已达上限，请指定 repos、path_prefix 或 extensions 缩小检索范围。");
  }
  if (timedOutRepos.length) {
    hints.push(`以下仓库检索超时已跳过：${timedOutRepos.join("、")}。`);
  }
  if (missingRefRepos.length) {
    hints.push(`以下仓库不存在引用 ${explicitRef || "默认基线"}：${missingRefRepos.join("、")}。`);
  }

  return {
    matches: allMatches,
    totalReturned: allMatches.length,
    matchedFileCount,
    searchedRepos: targets.map((repo) => repo.alias),
    truncated,
    timedOutRepos,
    fallbackRepos,
    ...(missingRefRepos.length ? { missingRefRepos } : {}),
    ...(hints.length ? { hint: hints.join(" ") } : {}),
  };
}
