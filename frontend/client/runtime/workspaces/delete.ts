import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gitExecution } from "../git/context.ts";
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    gitExecution.getStore()?.executable || "git",
    [...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []), "-C", cwd, ...args],
    {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
const normalizeForCompare = (value: string) =>
  process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const samePath = (left: string, right: string) =>
  normalizeForCompare(left) === normalizeForCompare(right);
const inside = (root: string, target: string) => {
  const rel = path.relative(normalizeForCompare(root), normalizeForCompare(target));
  return Boolean(rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
};
export function removeLocalWorkspace(options: {
  id: string;
  parentDirectory: string;
  workspaceFile: string;
  backupDirectory: string;
  mounts: Array<{ folder_path: string }>;
  /** `workspaceId` separates another account's copy of this workspace from a different workspace. */
  otherMounts: Array<{ folder_path: string; workspaceId?: string }>;
  discardChanges: boolean;
}) {
  const {
    id,
    parentDirectory,
    workspaceFile,
    backupDirectory,
    mounts,
    otherMounts,
    discardChanges,
  } = options;
  const parent = fs.realpathSync(parentDirectory);
  const requestedFile = path.resolve(workspaceFile);
  // The .code-workspace document is optional; the directory itself is the workspace.
  const hasFile = fs.existsSync(requestedFile);
  // Resolve the workspace directory: a workbench root may itself be reached through a symlink.
  const root = fs.realpathSync(path.dirname(requestedFile));
  const file = path.join(root, path.basename(requestedFile));
  // Only dedicated, directly managed workspace directories may be removed.
  if (
    !samePath(path.dirname(root), parent) ||
    !/^(cw-|requirements-).+/.test(path.basename(root)) ||
    (hasFile && fs.lstatSync(file).isSymbolicLink())
  )
    throw new Error("仅支持清理工作台父目录内独立的 Workspace 目录；外部目录或符号链接请手动处理");
  const repositories = new Set<string>();
  for (const mount of mounts) {
    const declared = path.resolve(mount.folder_path);
    if (!inside(root, declared) || !fs.existsSync(declared)) continue;
    const real = fs.realpathSync(declared);
    if (!samePath(real, declared)) throw new Error("Workspace 内有符号链接挂载，请先移除链接");
    const top = fs.realpathSync(git(real, "rev-parse", "--show-toplevel"));
    if (!inside(root, top)) throw new Error("挂载目录并非独立仓库，拒绝清理");
    repositories.add(top);
  }
  const repos = [...repositories];
  const metadata: string[] = [];
  const extraFiles: string[] = [];
  const warnings: string[] = [];
  const isFinderMetadata = (p: string) =>
    path.basename(p) === ".DS_Store" && fs.lstatSync(p).isFile();
  const blocking = otherMounts.filter((m) => {
    try {
      const p = fs.realpathSync(m.folder_path);
      return p === root || inside(root, p);
    } catch {
      return false;
    }
  });
  if (blocking.length)
    throw new Error(
      blocking.some((m) => m.workspaceId !== id)
        ? "目录仍被其他 Workspace 挂载，请先解除引用"
        : "该目录还被同一 Workspace 在其他账号下的本机副本引用，请先切换到那个账号移除",
    );
  // No unknown files (including ignored files) are silently discarded.
  const inspect = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const p = path.join(directory, entry.name);
      if ((hasFile && p === file) || repos.includes(p)) continue;
      if (isFinderMetadata(p) || entry.name === ".cwm-owner.json") {
        metadata.push(p);
        continue;
      }
      if (entry.isFile()) {
        extraFiles.push(p);
        warnings.push(`Workspace 包含额外文件，继续删除将丢弃：${p}`);
        continue;
      }
      if (entry.isDirectory() && repos.some((r) => inside(p, r))) inspect(p);
      else throw new Error(`目录包含额外文件，请先处理：${p}`);
    }
  };
  inspect(root);
  const plans = repos.map((repo) => {
    let changedFiles = 0;
    for (const entry of git(
      repo,
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--ignored",
    )
      .split("\0")
      .filter(Boolean)) {
      const p = path.resolve(repo, entry.slice(3));
      if (
        (entry.startsWith("?? ") || entry.startsWith("!! ")) &&
        inside(repo, p) &&
        isFinderMetadata(p)
      )
        metadata.push(p);
      else changedFiles += 1;
    }
    if (changedFiles)
      warnings.push(`${repo} 存在未提交、未跟踪或忽略文件，继续删除将丢弃这些本地内容。`);
    const common = fs.realpathSync(
      git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
    if (repos.some((r) => r !== repo && inside(r, repo))) throw new Error("不支持嵌套仓库清理");
    if (inside(root, common) && common !== path.join(repo, ".git"))
      throw new Error("Git 公共目录位于其他待删除目录内，请手动处理");
    const linked = common !== path.join(repo, ".git");
    // Linked worktrees share refs/stashes with their source repository; these survive removal.
    if (
      git(
        repo,
        "rev-list",
        "--max-count=1",
        "HEAD",
        ...(!linked ? ["--branches", "--tags"] : []),
        "--not",
        "--remotes",
      )
    )
      warnings.push(
        `${repo} 存在未推送提交或无法确认远端备份。继续删除会清理工作目录，Git 提交将保留在源仓库或本地 Git 备份中。`,
      );
    if (!linked && git(repo, "stash", "list"))
      warnings.push(`${repo} 存在 stash，将随 Git 数据备份保留，工作目录仍会删除。`);
    const worktreeLines = git(repo, "worktree", "list", "--porcelain")
      .split(/\r?\n/)
      .map((line) => line.trim());
    if (!linked && worktreeLines.filter((l) => l.startsWith("worktree ")).length > 1)
      throw new Error("仓库仍有其他 worktree，不能删除其主仓库");
    if (worktreeLines.some((l) => l === "locked" || l.startsWith("locked ")))
      throw new Error("仓库有锁定的 worktree，请先解锁");
    return { repo, common, linked };
  });
  if (warnings.length && !discardChanges) return { requiresConfirmation: true, warnings };
  // Pin detached HEADs before removing linked worktrees so local commits stay reachable.
  for (const plan of plans.filter((p) => p.linked)) {
    if (!git(plan.repo, "branch", "--show-current")) {
      const head = git(plan.repo, "rev-parse", "HEAD");
      git(plan.repo, "update-ref", `refs/workbench-deleted/${id}/${head}`, head);
    }
  }
  // Preserve independent clones' Git history and branch refs before removing working files.
  for (const plan of plans.filter((p) => !p.linked)) {
    const backup = path.join(
      backupDirectory,
      "deleted-workspace-git",
      id,
      String(Date.now()),
      path.relative(root, plan.repo),
    );
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.cpSync(plan.common, backup, { recursive: true, errorOnExist: true, force: false });
  }
  // Only remove recognized metadata once every repository has passed validation.
  for (const p of metadata) {
    if (
      !isFinderMetadata(p) &&
      !(path.basename(p) === ".cwm-owner.json" && fs.lstatSync(p).isFile())
    )
      throw new Error(`文件类型已变化，取消清理：${p}`);
    fs.unlinkSync(p);
  }
  for (const p of extraFiles) {
    if (!fs.lstatSync(p).isFile()) throw new Error(`文件类型已变化，取消清理：${p}`);
    fs.unlinkSync(p);
  }
  for (const plan of plans) {
    if (plan.linked)
      git(
        parent,
        "--git-dir=" + plan.common,
        "worktree",
        "remove",
        ...(discardChanges ? ["--force"] : []),
        plan.repo,
      );
    else fs.rmSync(plan.repo, { recursive: true });
  }
  // rmdir, not recursive rm: concurrent or unexpected new files are preserved.
  if (hasFile) fs.unlinkSync(file);
  const removeEmpty = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) removeEmpty(path.join(directory, entry.name));
    }
    fs.rmdirSync(directory);
  };
  removeEmpty(root);
  return { deleted: true };
}
