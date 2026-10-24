import type { WorkspaceMount } from "@code-workspace/contracts";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import { checkedPath, inside } from "./paths.ts";

/**
 * Move a workspace copy that sits outside the current working directory into it.
 *
 * The working directory is where copies live, and the page only counts a copy as local when it is
 * inside it. A copy made under an earlier directory therefore reads as virtual, and mounting again
 * has to put it here: reusing the old directory would report success while leaving nothing at the
 * current root, and creating a fresh copy is impossible while the branch is still checked out at
 * the old path. Moving keeps local edits and is undone by moving the directory back.
 */
export async function relocateMount(options: {
  root: string;
  mount: WorkspaceMount;
  log: (line: string) => void;
}): Promise<WorkspaceMount> {
  const { root, mount, log } = options;
  if (!inside(mount.directory, mount.workspaceFile))
    throw new Error("本机副本的 Workspace 文件不在副本目录内，无法随工作目录移动");
  const target = checkedPath(root, path.join(root, path.basename(mount.directory)), false);
  if (fs.existsSync(target)) throw new Error("新的工作目录里已有同名目录：" + target);
  log("工作目录已变更，移动本机副本：" + mount.directory + " → " + target);
  try {
    fs.renameSync(mount.directory, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EXDEV")
      throw new Error("新的工作目录与旧副本不在同一磁盘，无法直接移动；请先移除本机副本后重新挂载");
    throw error;
  }
  const moved: WorkspaceMount = {
    ...mount,
    managedRoot: root,
    directory: target,
    workspaceFile: path.join(target, path.basename(mount.workspaceFile)),
  };
  // A linked worktree stores its administrative directory by absolute path; the move breaks that
  // link, and repairing it here is what lets the repository keep working from the new location.
  for (const folder of workspaceFolders(moved)) {
    if (!folder) continue;
    await runGit(folder, ["worktree", "repair"]).catch(() => {});
  }
  return moved;
}

/** Directories the workspace document mounts; an unreadable document leaves nothing to repair. */
function workspaceFolders(mount: WorkspaceMount): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(mount.workspaceFile, "utf8")) as {
      folders?: Array<{ path?: string }>;
    };
    return (parsed.folders ?? [])
      .map((folder) => (folder.path ? path.resolve(mount.directory, folder.path) : ""))
      .filter((folder) => {
        if (!folder || !inside(mount.directory, folder)) return false;
        try {
          return fs.statSync(path.join(folder, ".git")).isFile();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}
