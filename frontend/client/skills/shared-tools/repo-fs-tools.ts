import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "../../runtime/index.ts";

const OBJECT = {
  type: "object",
  additionalProperties: false,
} as const;

const IGNORE_DIRS = new Set([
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
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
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
  ".jar",
  ".war",
  ".class",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".pyc",
  ".sqlite",
  ".db",
]);

function safeRelative(root: string, value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("path 无效");
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").includes("..")) throw new Error("path 无效");
  const absolute = path.resolve(root, normalized);
  const rootResolved = path.resolve(root);
  if (absolute !== rootResolved && !absolute.startsWith(rootResolved + path.sep)) {
    throw new Error("path 越界");
  }
  return { absolute, relative: normalized };
}

function shouldSkipDir(name: string): boolean {
  return IGNORE_DIRS.has(name) || (name.startsWith(".") && name !== ".");
}

/**
 * Sandboxed read-only repository filesystem tools (tree listing, path search & 8KB text file reading).
 */
export function createRepoFsTools(root: string): AgentTool[] {
  return [
    {
      name: "list_tree",
      description:
        "列出仓库相对路径下的文件与目录名（自动跳过构建/依赖缓存目录），默认深度 2，最多 80 项。",
      parameters: {
        ...OBJECT,
        properties: {
          path: { type: "string", description: "相对路径，默认根目录 '.'" },
          depth: { type: "integer", description: "递归深度 1~3，默认 2" },
        },
      },
      execute: async (args) => {
        const target = safeRelative(root, args.path || ".");
        const depth = Math.min(3, Math.max(1, Number(args.depth) || 2));
        const entries: string[] = [];
        let truncated = false;
        const walk = (dir: string, prefix: string, level: number) => {
          if (level > depth) return;
          let names: string[];
          try {
            names = fs.readdirSync(dir);
          } catch {
            return;
          }
          for (const name of names.sort()) {
            if (entries.length >= 80) {
              truncated = true;
              return;
            }
            const absolute = path.join(dir, name);
            let isDir = false;
            try {
              isDir = fs.statSync(absolute).isDirectory();
            } catch {
              continue;
            }
            if (isDir && shouldSkipDir(name)) continue;
            const relative = (prefix ? prefix + "/" : "") + name;
            entries.push(relative + (isDir ? "/" : ""));
            if (isDir) walk(absolute, relative, level + 1);
          }
        };
        if (!fs.existsSync(target.absolute)) return { error: "路径不存在" };
        if (!fs.statSync(target.absolute).isDirectory()) return { error: "不是目录" };
        walk(target.absolute, target.relative === "." ? "" : target.relative, 1);
        return {
          entries,
          truncated,
          ...(truncated
            ? { hint: "条目已达 80 上限，可指定更具体的子目录 path 或使用 find_files。" }
            : {}),
        };
      },
    },
    {
      name: "find_files",
      description:
        "按文件名关键字或扩展名在仓库内检索相对路径（最多 60 项），适合定位路由、页面、配置或模块文件。",
      parameters: {
        ...OBJECT,
        properties: {
          path: { type: "string", description: "起始相对目录，默认 '.'" },
          query: { type: "string", description: "路径/文件名包含的关键字（不区分大小写）" },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: "扩展名过滤，例如 ['.tsx', '.vue', '.py']",
          },
        },
      },
      execute: async (args) => {
        const target = safeRelative(root, args.path || ".");
        if (!fs.existsSync(target.absolute)) return { error: "路径不存在" };
        if (!fs.statSync(target.absolute).isDirectory()) return { error: "不是目录" };
        const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const exts = Array.isArray(args.extensions)
          ? args.extensions
              .map((item) =>
                String(item || "")
                  .trim()
                  .toLowerCase(),
              )
              .filter(Boolean)
              .map((ext) => (ext.startsWith(".") ? ext : "." + ext))
          : [];
        if (!query && !exts.length) {
          return { error: "请至少提供 query 或 extensions 之一" };
        }
        const files: string[] = [];
        let truncated = false;
        let visited = 0;
        const queue: Array<{ dir: string; prefix: string }> = [
          { dir: target.absolute, prefix: target.relative === "." ? "" : target.relative },
        ];
        let head = 0;
        while (head < queue.length && visited < 6_000) {
          const current = queue[head++]!;
          let dirents: fs.Dirent[];
          try {
            dirents = fs.readdirSync(current.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          dirents.sort((a, b) => a.name.localeCompare(b.name));
          for (const dirent of dirents) {
            if (dirent.isDirectory()) {
              if (shouldSkipDir(dirent.name)) continue;
              const prefix = current.prefix ? `${current.prefix}/${dirent.name}` : dirent.name;
              queue.push({ dir: path.join(current.dir, dirent.name), prefix });
              continue;
            }
            if (!dirent.isFile()) continue;
            visited += 1;
            if (visited > 6_000) {
              truncated = true;
              break;
            }
            const relative = current.prefix ? `${current.prefix}/${dirent.name}` : dirent.name;
            const lower = relative.toLowerCase();
            if (query && !lower.includes(query)) continue;
            if (exts.length && !exts.some((ext) => lower.endsWith(ext))) continue;
            if (files.length >= 60) {
              truncated = true;
              break;
            }
            files.push(relative);
          }
          if (files.length >= 60) break;
        }
        return {
          files,
          truncated,
          ...(truncated
            ? { hint: "结果已达上限，请缩小 path 目录范围或提供更精确的 query。" }
            : {}),
        };
      },
    },
    {
      name: "read_file",
      description:
        "读取仓库内一个文本文件的前 8KB，用于核对 README、构建清单、路由、页面、实体模型或核心模块。",
      parameters: {
        ...OBJECT,
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async (args) => {
        const target = safeRelative(root, args.path);
        if (!fs.existsSync(target.absolute) || !fs.statSync(target.absolute).isFile()) {
          return { error: "文件不存在" };
        }
        const ext = path.extname(target.relative).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) {
          return { error: "不支持读取二进制文件" };
        }
        const raw = fs.readFileSync(target.absolute);
        const sample = raw.subarray(0, Math.min(raw.length, 1024));
        if (sample.includes(0)) {
          return { error: "不支持读取二进制文件" };
        }
        return {
          path: target.relative,
          content: raw.subarray(0, 8_192).toString("utf8"),
          truncated: raw.length > 8_192,
        };
      },
    },
  ];
}
