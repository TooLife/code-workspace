import type { RepositoryMode } from "../contracts.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit, tryGit } from "../git/commands.ts";
import { fetchOriginBranchCommit, fromBranchName } from "../git/commits.ts";

export interface WorkspaceInput {
  parent: string;
  slug: string;
  description?: string;
  workspaceDirectory?: string;
  outputWorkspace?: string;
  repositories: Array<{
    alias: string;
    sourcePath: string;
    branch: string;
    fromBranch?: string;
    mode: RepositoryMode;
    subpath?: string;
  }>;
}
export interface WorkspaceResult {
  slug: string;
  workspace: string;
  path: string;
  opened: 0;
}
type Repository = WorkspaceInput["repositories"][number];
const DEFAULT_BASE = "origin/production";

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function stat(file: string) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function commonDirectory(source: string): Promise<string> {
  const common = await runGit(source, ["rev-parse", "--git-common-dir"]);
  return fs.realpathSync.native(path.resolve(source, common));
}
async function hasRef(source: string, ref: string): Promise<boolean> {
  return (await tryGit(source, ["show-ref", "--verify", "--quiet", ref])) !== undefined;
}
async function resolveBase(source: string, preferred: string): Promise<string> {
  const remoteFrom =
    (await runGit(source, ["remote"])).split(/\r?\n/).includes("origin") &&
    fromBranchName(preferred);
  if (remoteFrom) {
    try {
      return await fetchOriginBranchCommit(source, preferred);
    } catch {
      throw new Error("无法同步远端 From 分支：" + preferred);
    }
  }
  const candidates = [preferred];
  if (!preferred.startsWith("origin/") && !preferred.startsWith("refs/"))
    candidates.push(`origin/${preferred}`, `refs/heads/${preferred}`);
  candidates.push(
    "refs/remotes/origin/HEAD",
    "origin/production",
    "origin/main",
    "origin/master",
    "origin/develop",
    "HEAD",
  );
  for (const ref of candidates) {
    const commit = await tryGit(source, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
    if (commit !== undefined) return commit;
  }
  throw new Error("没有可用的 From 分支或 HEAD");
}
async function occupiedPath(source: string, branch: string): Promise<string | undefined> {
  const records = (await runGit(source, ["worktree", "list", "--porcelain", "-z"])).split("\0\0");
  for (const record of records) {
    const fields = record.split("\0");
    if (fields.includes(`branch refs/heads/${branch}`))
      return fields.find((field) => field.startsWith("worktree "))?.slice(9);
  }
}
async function ensureClean(dest: string): Promise<void> {
  if (await runGit(dest, ["status", "--porcelain"]))
    throw new Error(`${dest} 有未提交改动，已停止切换分支`);
}
async function checkout(
  dest: string,
  branch: string,
  preferred: string,
  allowCreate: boolean,
  log: (line: string) => void,
): Promise<void> {
  if (!branch || (await runGit(dest, ["branch", "--show-current"])) === branch) return;
  await ensureClean(dest);
  if (await hasRef(dest, `refs/heads/${branch}`)) {
    await runGit(dest, ["checkout", branch], { onLog: log });
  } else if (await hasRef(dest, `refs/remotes/origin/${branch}`)) {
    await runGit(dest, ["checkout", "-b", branch, "--track", `origin/${branch}`], { onLog: log });
  } else if (allowCreate) {
    await runGit(dest, ["checkout", "-b", branch, await resolveBase(dest, preferred)], {
      onLog: log,
    });
  } else {
    throw new Error(`无法在 ${dest} 切换到 ${branch}：分支不存在`);
  }
}

/** Materialize mounts, then atomically publish their workspace document. Failed Git work is retained. */
export async function createWorkspace(
  input: WorkspaceInput,
  onLog: (line: string) => void = () => {},
): Promise<WorkspaceResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.slug)) throw new Error("Workspace 名称无效");
  if (!Array.isArray(input.repositories) || !input.repositories.length)
    throw new Error("至少需要一个仓库");
  const parent = path.resolve(input.parent);
  const current = path.join(parent, `cw-${input.slug}`),
    legacy = path.join(parent, `requirements-${input.slug}`);
  const directory = path.resolve(
    input.workspaceDirectory ||
      (fs.existsSync(current) ? current : fs.existsSync(legacy) ? legacy : current),
  );
  const output = path.resolve(
    input.outputWorkspace || path.join(directory, `${path.basename(directory)}.code-workspace`),
  );
  if (stat(directory)?.isSymbolicLink() || stat(output)?.isSymbolicLink())
    throw new Error("Workspace 目标不能是符号链接");
  const original = stat(output) ? fs.readFileSync(output) : undefined;
  const aliases = new Set<string>();
  const prepared: Array<{
    repo: Repository;
    source: string;
    common: string;
    main: string;
    branch: string;
  }> = [];
  // Validate the entire request before performing Git mutations or creating the target directory.
  for (const repo of input.repositories) {
    if (
      !/^[A-Za-z0-9._-]+$/.test(repo.alias) ||
      [".", "..", ".git"].includes(repo.alias.toLowerCase())
    )
      throw new Error("仓库 ALIAS 无效");
    const aliasKey = process.platform === "linux" ? repo.alias : repo.alias.toLowerCase();
    if (aliases.has(aliasKey)) throw new Error("仓库 ALIAS 重复");
    aliases.add(aliasKey);
    if (!["worktree", "checkout"].includes(repo.mode)) throw new Error("仓库模式无效");
    if (
      repo.subpath &&
      (path.isAbsolute(repo.subpath) ||
        path.win32.isAbsolute(repo.subpath) ||
        repo.subpath.split(/[\\/]/).includes("..") ||
        repo.subpath.includes("\0"))
    )
      throw new Error("SUBPATH 必须是仓库内相对路径");
    if (!repo.sourcePath) throw new Error("SOURCE 不能为空");
    const source = fs.realpathSync.native(path.resolve(repo.sourcePath));
    if ((await runGit(source, ["rev-parse", "--is-inside-work-tree"])) !== "true")
      throw new Error(`SOURCE 不是 Git 工作目录：${source}`);
    if (repo.branch) {
      if (repo.branch.startsWith("-") || repo.branch.includes("@{")) throw new Error("分支无效");
      await runGit(source, ["check-ref-format", "--branch", repo.branch]);
    }
    if (repo.fromBranch && (repo.fromBranch.startsWith("-") || /[\0\r\n]/.test(repo.fromBranch)))
      throw new Error("From 分支无效");
    const common = await commonDirectory(source);
    // The first record identifies the main checkout even when SOURCE is a linked worktree.
    const mainRecord = (await runGit(source, ["worktree", "list", "--porcelain", "-z"])).split(
      "\0",
    )[0];
    const main = mainRecord.startsWith("worktree ") ? mainRecord.slice(9) : source;
    const branch =
      repo.branch ||
      (repo.mode === "checkout" ? repo.fromBranch : "") ||
      (await runGit(source, ["branch", "--show-current"]));
    if (branch) {
      if (branch.startsWith("-") || branch.includes("@{")) throw new Error("分支无效");
      await runGit(source, ["check-ref-format", "--branch", branch]);
    }
    const dest = path.join(directory, repo.alias);
    if (stat(dest)?.isSymbolicLink()) throw new Error(`目标不能是符号链接：${dest}`);
    if (
      fs.existsSync(dest) &&
      [fs.realpathSync.native(main), fs.realpathSync.native(source)].includes(
        fs.realpathSync.native(dest),
      )
    )
      throw new Error("目标目录不能复用源仓库自身");
    prepared.push({ repo, source, common, main, branch });
  }
  fs.mkdirSync(directory, { recursive: true });
  const folders: Array<{ name: string; path: string }> = [];
  const metadata: Array<{
    alias: string;
    branch: string;
    from_branch: string;
    from_mode: RepositoryMode;
  }> = [];
  for (const { repo, source, common, main, branch } of prepared) {
    const dest = path.join(directory, repo.alias),
      preferred = repo.fromBranch || DEFAULT_BASE;
    if ((await runGit(main, ["remote"])).split(/\r?\n/).includes("origin")) {
      onLog(`刷新远端：${repo.alias}`);
      if ((await tryGit(main, ["fetch", "origin", "--prune"])) === undefined)
        onLog(`远端刷新失败，继续使用本地引用：${repo.alias}`);
    }
    if (stat(dest)) {
      if (stat(dest)?.isSymbolicLink()) throw new Error(`目标不能是符号链接：${dest}`);
      const root = await runGit(dest, ["rev-parse", "--show-toplevel"]);
      if (fs.realpathSync.native(root) !== fs.realpathSync.native(dest))
        throw new Error(`目标目录不是仓库根目录：${dest}`);
      const linked = (await commonDirectory(dest)) === common;
      if (repo.mode === "checkout" && linked)
        throw new Error(`目标已是源仓的 linked worktree：${dest}`);
      if (repo.mode === "worktree" && !linked) throw new Error(`目标已是独立 clone：${dest}`);
      onLog(`复用 ${repo.mode}：${repo.alias}`);
      await checkout(dest, branch, preferred, repo.mode === "checkout", onLog);
    } else if (repo.mode === "checkout") {
      onLog(`克隆独立目录：${repo.alias}`);
      await runGit(main, ["clone", "--local", "--", main, dest], { onLog });
      const originUrl = await tryGit(main, ["remote", "get-url", "origin"]);
      if (originUrl) {
        await runGit(dest, ["remote", "set-url", "origin", originUrl]);
        if ((await tryGit(dest, ["fetch", "origin", "--prune"])) === undefined)
          onLog(`远端刷新失败，继续使用本地引用：${repo.alias}`);
      }
      await checkout(dest, branch, preferred, true, onLog);
    } else {
      if (branch) {
        const occupied = await occupiedPath(main, branch);
        if (occupied) throw new Error(`分支 ${branch} 已在其他 worktree 检出：${occupied}`);
      }
      onLog(`创建 worktree：${repo.alias}`);
      const args = ["worktree", "add"];
      if (!branch) args.push("--detach", dest, await runGit(source, ["rev-parse", "HEAD"]));
      else if (await hasRef(main, `refs/heads/${branch}`)) args.push(dest, branch);
      else if (await hasRef(main, `refs/remotes/origin/${branch}`))
        args.push("-b", branch, dest, `origin/${branch}`);
      else args.push("-b", branch, dest, await resolveBase(main, preferred));
      await runGit(main, args, { onLog });
    }
    const folder = path.resolve(dest, repo.subpath || "");
    if (
      !fs.existsSync(folder) ||
      !inside(fs.realpathSync.native(dest), fs.realpathSync.native(folder))
    )
      throw new Error(`SUBPATH 不存在或超出仓库：${folder}`);
    // Editing reads a temporary document outside directory, then rebases these mount paths.
    folders.push({
      name: repo.alias,
      path: path.relative(directory, folder).split(path.sep).join("/"),
    });
    metadata.push({
      alias: repo.alias,
      branch: await runGit(dest, ["rev-parse", "--abbrev-ref", "HEAD"]),
      from_branch: repo.fromBranch || "",
      from_mode: repo.mode,
    });
  }
  const document = {
    folders,
    settings: {
      "window.title": `${input.slug} — \${rootName}`,
      "codeWorkspace.name": input.slug,
      "codeWorkspace.description": input.description || "",
      "codeWorkspace.repos": metadata,
      "files.exclude": { "**/target": true, "**/node_modules": true, "**/.git/objects": true },
    },
  };
  // Leave an existing document untouched if an external writer changed it during Git operations.
  if (
    stat(output)?.isSymbolicLink() ||
    (original ? !fs.existsSync(output) || !fs.readFileSync(output).equals(original) : stat(output))
  )
    throw new Error("Workspace 文件已被外部修改，已停止写入");
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(document, null, 2) + "\n", {
      flag: "wx",
      mode: original ? fs.statSync(output).mode & 0o777 : 0o600,
    });
    fs.renameSync(temporary, output);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  onLog(`Workspace 已生成：${output}`);
  return { slug: input.slug, workspace: output, path: directory, opened: 0 };
}
