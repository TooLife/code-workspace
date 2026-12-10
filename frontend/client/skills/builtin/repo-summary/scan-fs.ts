import fs from "node:fs";
import path from "node:path";

export type EntityKind = "entity" | "schema" | "page" | "api" | "store" | "module";

export type EntityItem = {
  name: string;
  path: string;
  package?: string;
  kind?: EntityKind;
  language?: string;
};

export type EntityScan = {
  language: string;
  languages?: string[];
  scanned: boolean;
  items: EntityItem[];
  truncated: boolean;
  note?: string;
};

export type TechStackScan = {
  items: string[];
  evidence: string[];
};

export type ProjectKind = "backend" | "frontend" | "fullstack" | "library" | "infra" | "unknown";

export type SurfaceItem = {
  name: string;
  path: string;
  kind: "page" | "api" | "store" | "module";
  language?: string;
};

export type ManifestMeta = {
  path: string;
  name?: string;
  description?: string;
  scripts?: string[];
};

export type ProjectStructureScan = {
  kind: ProjectKind;
  topDirs: string[];
  workspaces: string[];
  manifests: ManifestMeta[];
  readmeExcerpt?: string;
  pages: SurfaceItem[];
  apis: SurfaceItem[];
  stores: SurfaceItem[];
};

export type RepoFileEntry = {
  /** 相对于仓库根目录（root）的路径，统一使用 `/` 分隔，便于直接传给 read_file。 */
  relative: string;
  /** 相对于扫描范围（subpath 或 root）的路径，用于判断顶层配置与目录层级。 */
  scoped: string;
  /** 相对扫描范围的目录深度（0 表示根目录直接文件）。 */
  depth: number;
};

export type RepoFileSnapshot = {
  root: string;
  subpath: string;
  files: RepoFileEntry[];
  topDirs: string[];
  truncated: boolean;
};

/** 单仓实体/边界条目采集上限，避免超大领域模型占满模型上下文。 */
export const MAX_ENTITIES = 200;
/** 单次广度优先目录遍历文件上限。 */
export const MAX_FILES = 8_000;

export const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "build",
  "dist",
  "out",
  ".idea",
  ".vscode",
  "vendor",
  "__pycache__",
  ".gradle",
  "coverage",
  "venv",
  ".venv",
  "env",
  "bin",
  "obj",
  "Pods",
  "DerivedData",
  "htmlcov",
  "storybook-static",
  "tmp",
  "temp",
  "logs",
]);

/** 常见样板/通用文件名，不应作为独立业务边界或检索词输出。 */
export const GENERIC_BOUNDARY_NAMES = new Set([
  "index",
  "main",
  "app",
  "root",
  "layout",
  "default",
  "base",
  "common",
  "shared",
  "core",
  "utils",
  "util",
  "helper",
  "helpers",
  "types",
  "type",
  "constants",
  "constant",
  "config",
  "configs",
  "env",
  "router",
  "routes",
  "route",
  "store",
  "stores",
  "api",
  "client",
  "http",
  "request",
  "axios",
  "fetch",
  "hooks",
  "hook",
  "styles",
  "style",
  "theme",
  "assets",
  "components",
  "component",
  "error",
  "notfound",
  "loading",
  "forbidden",
  "unauthorized",
  "404",
  "500",
  "_app",
  "_document",
  "_error",
  "_layout",
  "page",
  "view",
  "screen",
  "model",
  "models",
  "entity",
  "entities",
  "schema",
  "schemas",
  "service",
  "services",
  "controller",
  "controllers",
  "handler",
  "handlers",
  "dto",
  "vo",
  "po",
  "do",
  "mixin",
  "timestampmixin",
  "basemodel",
  "baseentity",
  "declarativebase",
  "abstractentity",
  "meta",
  "init",
  "__init__",
  "local",
  "deps",
  "dependencies",
  "middleware",
  "middlewares",
  "exceptions",
  "errors",
]);

export function normalizePosix(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * 广度优先遍历仓库文件，保证顶层构建清单、README 与浅层模块优先且按名称稳定排序采集。
 */
export function collectRepoFiles(root: string, subpath = ""): RepoFileSnapshot {
  const cleanSubpath = normalizePosix(subpath);
  const base = cleanSubpath ? path.join(root, cleanSubpath) : root;
  if (!fs.existsSync(base)) {
    return { root, subpath: cleanSubpath, files: [], topDirs: [], truncated: false };
  }
  const files: RepoFileEntry[] = [];
  const topDirs: string[] = [];
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }];
  let head = 0;

  while (head < queue.length) {
    const { dir, depth } = queue[head++]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        const absolute = path.join(dir, entry.name);
        if (depth === 0 && topDirs.length < 30) {
          topDirs.push(entry.name);
        }
        queue.push({ dir: absolute, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_FILES) {
        truncated = true;
        return { root, subpath: cleanSubpath, files, topDirs, truncated };
      }
      const absolute = path.join(dir, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      const scoped = path.relative(base, absolute).split(path.sep).join("/");
      files.push({ relative, scoped, depth });
    }
  }
  return { root, subpath: cleanSubpath, files, topDirs, truncated };
}

export function readText(root: string, relative: string, limit = 64_000): string {
  try {
    const raw = fs.readFileSync(path.join(root, relative));
    return raw.subarray(0, limit).toString("utf8");
  } catch {
    return "";
  }
}

export function uniquePush(target: string[], value: string) {
  if (value && !target.includes(value)) target.push(value);
}

export function isTestOrFixturePath(scopedPath: string): boolean {
  const lower = scopedPath.toLowerCase();
  if (
    /(?:^|\/)(?:tests?|__tests__|__mocks__|specs?|fixtures?|testdata|e2e|cypress|playwright|storybook|stories|mocks?)\//.test(
      lower,
    )
  ) {
    return true;
  }
  if (/(?:^|\/)src\/test\//.test(lower)) return true;
  if (
    /(?:\.(?:test|spec|stories|story|mock|d)\.[^/]+|_test\.go|(?:^|\/)test_[^/]+\.py|(?:^|\/)conftest\.py)$/.test(
      lower,
    )
  ) {
    return true;
  }
  return false;
}

export function isMigrationOrGeneratedPath(scopedPath: string): boolean {
  const lower = scopedPath.toLowerCase();
  if (/(?:^|\/)(?:migrations?|alembic\/versions|generated|gen)\//.test(lower)) return true;
  if (/(?:\.pb\.go|_gen\.go|\.generated\.[^/]+)$/.test(lower)) return true;
  return false;
}

export function isGenericBoundaryName(name: string): boolean {
  const clean = name.trim().toLowerCase();
  if (!clean || clean.length < 2) return true;
  return GENERIC_BOUNDARY_NAMES.has(clean);
}

export function toPascalIdentifier(raw: string): string {
  return raw
    .replace(/\.[^.]+$/, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export function languageFromExtension(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".kt") || lower.endsWith(".kts")) return "kotlin";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".mts")) {
    return "typescript";
  }
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs")) {
    return "javascript";
  }
  if (lower.endsWith(".vue")) return "vue";
  if (lower.endsWith(".svelte")) return "svelte";
  if (lower.endsWith(".astro")) return "astro";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".cs")) return "csharp";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".php")) return "php";
  if (lower.endsWith(".rb")) return "ruby";
  if (lower.endsWith(".dart")) return "dart";
  if (lower.endsWith(".swift")) return "swift";
  if (lower.endsWith(".prisma")) return "prisma";
  if (lower.endsWith(".proto")) return "protobuf";
  if (lower.endsWith(".graphql") || lower.endsWith(".gql")) return "graphql";
  return undefined;
}
