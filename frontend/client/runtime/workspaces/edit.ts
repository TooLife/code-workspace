import type { RepositoryMode, WorkspaceDefinition } from "../contracts.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit as git } from "../git/commands.ts";
import { fetchOriginBranchCommit, fromBranchName } from "../git/commits.ts";
import { createWorkspace } from "./create.ts";
type Selection = {
  repositoryId: string;
  branch: string;
  branchAction?: "existing" | "create";
  mode?: RepositoryMode;
  fromRef?: string;
};
type Mount = {
  repository_id: string;
  mount_alias: string;
  folder_path: string;
  branch: string;
  mode: string;
};
type Repository = {
  id: string;
  alias: string;
  canonical_path: string;
  subpath: string;
  remote_url: string | null;
};

async function resolveFromRef(source: string, alias: string, value: string): Promise<string> {
  const ref = value.trim();
  const remoteName = fromBranchName(ref);
  if (remoteName && (await git(source, ["remote"])).split(/\r?\n/).includes("origin")) {
    try {
      await fetchOriginBranchCommit(source, remoteName);
    } catch {
      throw new Error(
        alias + " 无法同步远端 From Branch「" + ref + "」，请检查网络、仓库权限和远端分支后重试",
      );
    }
    return "origin/" + remoteName;
  }
  const candidates = [ref];
  if (!ref.startsWith("origin/") && !ref.startsWith("refs/")) candidates.push("origin/" + ref);
  for (const candidate of candidates) {
    try {
      await git(source, ["rev-parse", "--verify", "--end-of-options", candidate + "^{commit}"]);
      return candidate;
    } catch {
      /* Try the remote-tracking form of a bare branch name. */
    }
  }
  throw new Error(
    alias + " 的 From Branch「" + ref + "」不存在，请填写有效的本地分支、origin/远端分支或提交",
  );
}

export async function editLocalWorkspace(options: {
  id: string;
  parent: string;
  file: string;
  definition: WorkspaceDefinition;
  sources: Record<string, string>;
  log: (line: string) => void;
}) {
  const { id, parent, file, definition: body, sources, log } = options;
  const baseline = fs.readFileSync(file, "utf8");
  const document = JSON.parse(baseline) as {
    folders: Array<{ name?: string; path?: string }>;
    settings?: Record<string, unknown>;
  };
  const directory = path.dirname(file);
  if (!Array.isArray(document.folders)) throw new Error("Workspace 文件格式无效");
  const saved = (document.settings?.["codeWorkspace.repos"] || []) as Array<Record<string, string>>;
  const mounts: Mount[] = document.folders.map((folder) => ({
    repository_id:
      body.repositories.find((repo) => repo.alias === folder.name)?.repositoryId ||
      folder.name ||
      "",
    mount_alias: folder.name || "",
    folder_path: path.resolve(directory, folder.path || ""),
    branch: saved.find((repo) => repo.alias === folder.name)?.branch || "",
    mode: saved.find((repo) => repo.alias === folder.name)?.from_mode || "worktree",
  }));
  const selected: Array<Selection & { repo: Repository; mount?: Mount }> = body.repositories.map(
    (repo) => ({
      repositoryId: repo.repositoryId,
      branch: repo.branch,
      branchAction: repo.branchAction,
      mode: repo.mode,
      fromRef: repo.fromRef,
      repo: {
        id: repo.repositoryId,
        alias: repo.alias,
        canonical_path: sources[repo.repositoryId],
        subpath: repo.subpath,
        remote_url: repo.remoteUrl,
      },
      mount: mounts.find((mount) => mount.mount_alias === repo.alias),
    }),
  );
  const changingMode = (item: Selection & { mount?: Mount }) =>
    Boolean(item.mount && item.mode && item.mode !== item.mount.mode);
  let expectedFile = baseline;
  const ensureUnchanged = () => {
    if (fs.readFileSync(file, "utf8") !== expectedFile)
      throw new Error("Workspace 文件已被外部修改，已停止写入，请刷新后重试");
  };
  const write = () => {
    ensureUnchanged();
    const text = JSON.stringify(document, null, 2) + "\n";
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, text, { flag: "wx", mode: fs.statSync(file).mode & 0o777 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    expectedFile = text;
  };
  const generated = path.join(directory, ".cwm-edit-" + randomUUID() + ".json");
  try {
    ensureUnchanged();
    // Validate every selection before changing any branch or creating resources.
    for (const item of selected) {
      let source = item.mount?.folder_path || "";
      if (item.mount) {
        if (!source || !fs.existsSync(source))
          throw new Error(item.repo.alias + " 的挂载目录不存在");
      } else {
        source = item.repo.canonical_path;
      }
      await git(source, ["check-ref-format", "--branch", item.branch]);
      if (item.branchAction) {
        if ((await git(source, ["remote"])).split(/\r?\n/).includes("origin")) {
          log("刷新远端分支：" + item.repo.alias);
          await git(source, ["fetch", "origin"]);
        }
        let exists = false;
        for (const ref of ["refs/heads/" + item.branch, "refs/remotes/origin/" + item.branch]) {
          try {
            await git(source, ["show-ref", "--verify", ref]);
            exists = true;
          } catch {}
        }
        if (
          item.branchAction === "create" &&
          exists &&
          (!item.mount || (await git(source, ["branch", "--show-current"])) !== item.branch)
        )
          throw new Error(item.repo.alias + " 的目标分支已存在，请选择使用已有分支");
        if (item.branchAction === "existing" && !exists)
          throw new Error(item.repo.alias + " 不存在目标分支，请选择创建新分支并指定 From Branch");
      }
      if (item.fromRef) item.fromRef = await resolveFromRef(source, item.repo.alias, item.fromRef);
      if (item.mount) {
        const actual = await git(source, ["branch", "--show-current"]);
        if (
          (actual !== item.branch || changingMode(item)) &&
          (await git(source, ["status", "--porcelain"]))
        )
          throw new Error(item.repo.alias + " 有未提交改动，请提交或暂存后再切换分支");
      } else {
        if (fs.existsSync(path.join(directory, item.repo.alias)))
          throw new Error(
            item.repo.alias + " 的目标目录已存在，不会覆盖。请先在 IDE 中重新挂载该目录",
          );
        if (
          item.repo.subpath &&
          (path.isAbsolute(item.repo.subpath) ||
            path.win32.isAbsolute(item.repo.subpath) ||
            item.repo.subpath.split(/[\\/]/).includes("..") ||
            item.repo.subpath.includes("\0"))
        )
          throw new Error("仓库 Subpath 无效");
      }
    }
    const backup = path.join(
      parent,
      ".workbench",
      "backups",
      "workspace-" + id + "-" + Date.now() + ".json",
    );
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, baseline, { flag: "wx", mode: 0o600 });
    log("配置备份：" + backup);
    const metadata = Array.isArray(document.settings?.["codeWorkspace.repos"])
      ? (document.settings!["codeWorkspace.repos"] as Array<Record<string, unknown>>)
      : [];
    document.settings = { ...document.settings, "codeWorkspace.repos": metadata };
    for (const item of selected.filter((item) => item.mount && !changingMode(item))) {
      const mount = item.mount!;
      const actual = await git(mount.folder_path, ["branch", "--show-current"]);
      if (actual !== item.branch) {
        ensureUnchanged();
        if (await git(mount.folder_path, ["status", "--porcelain"]))
          throw new Error(item.repo.alias + " 出现未提交改动，已停止切换");
        log("切换分支：" + mount.mount_alias + " → " + item.branch);
        if (item.branchAction === "create") {
          await git(mount.folder_path, [
            "checkout",
            "--no-track",
            "-b",
            item.branch,
            item.fromRef!,
          ]);
        } else {
          try {
            await git(mount.folder_path, ["show-ref", "--verify", "refs/heads/" + item.branch]);
          } catch {
            await git(mount.folder_path, ["fetch", "origin"]);
            await git(mount.folder_path, [
              "show-ref",
              "--verify",
              "refs/remotes/origin/" + item.branch,
            ]);
          }
          await git(mount.folder_path, ["checkout", item.branch]);
        }
      }
      const entry = metadata.find((m) => m.alias === mount.mount_alias);
      if (entry) {
        entry.branch = item.branch;
        if (item.branchAction === "create") entry.from_branch = item.fromRef;
      } else
        metadata.push({
          alias: mount.mount_alias,
          branch: item.branch,
          from_mode: mount.mode,
        });
      write();
    }
    const additions = selected.filter((item) => !item.mount);
    let added:
      | { folders: Array<{ name: string; path: string }>; settings: Record<string, unknown> }
      | undefined;
    if (additions.length) {
      await createWorkspace(
        {
          parent,
          slug: "edit-" + id,
          workspaceDirectory: directory,
          outputWorkspace: generated,
          repositories: additions.map((item) => ({
            alias: item.repo.alias,
            sourcePath: item.repo.canonical_path,
            branch: item.branch,
            fromBranch: item.fromRef,
            mode: item.mode || "checkout",
            subpath: item.repo.subpath,
          })),
        },
        log,
      );
      added = JSON.parse(fs.readFileSync(generated, "utf8"));
    }
    const conversions = selected.filter(changingMode);
    const convertedFolders: Array<{ name: string; path: string }> = [];
    const convertedMetadata: Array<Record<string, unknown>> = [];
    for (const item of conversions) {
      ensureUnchanged();
      const mount = item.mount!;
      if (await git(mount.folder_path, ["status", "--porcelain"]))
        throw new Error(item.repo.alias + " 有未提交改动，已停止转换挂载方式");
      const oldRoot = fs.realpathSync.native(
        await git(mount.folder_path, ["rev-parse", "--show-toplevel"]),
      );
      const subpath = path.relative(oldRoot, fs.realpathSync.native(mount.folder_path));
      if (subpath.split(path.sep).includes("..") || path.isAbsolute(subpath))
        throw new Error("挂载子目录不适合自动转换");
      const conversionDirectory = path.join(directory, ".workbench-mounts", randomUUID());
      log("转换挂载方式：" + mount.mount_alias + " → " + item.mode + "；原目录保留：" + oldRoot);
      await createWorkspace(
        {
          parent,
          slug: "convert-" + id,
          workspaceDirectory: conversionDirectory,
          outputWorkspace: generated,
          repositories: [
            {
              alias: mount.mount_alias,
              sourcePath: oldRoot,
              branch: item.branch,
              fromBranch: item.fromRef,
              mode: item.mode!,
              subpath,
            },
          ],
        },
        log,
      );
      const converted = JSON.parse(fs.readFileSync(generated, "utf8")) as {
        folders: Array<{ name: string; path: string }>;
        settings: Record<string, unknown>;
      };
      convertedFolders.push(
        ...converted.folders.map((folder) => ({
          ...folder,
          path: path
            .relative(directory, path.resolve(conversionDirectory, folder.path))
            .split(path.sep)
            .join("/"),
        })),
      );
      convertedMetadata.push(
        ...(converted.settings["codeWorkspace.repos"] as Array<Record<string, unknown>>),
      );
    }
    const removed = mounts.filter(
      (mount) => !selected.some((item) => item.repositoryId === mount.repository_id),
    );
    const replaced = [...removed, ...conversions.map((item) => item.mount!)];
    document.folders = document.folders.filter(
      (folder) =>
        !replaced.some(
          (mount) =>
            (folder.path &&
              path.resolve(directory, folder.path) === path.resolve(mount.folder_path)) ||
            folder.name === mount.mount_alias,
        ),
    );
    document.folders.push(...(added?.folders || []), ...convertedFolders);
    document.settings["codeWorkspace.repos"] = [
      ...metadata.filter((entry) => !replaced.some((mount) => mount.mount_alias === entry.alias)),
      ...((added?.settings["codeWorkspace.repos"] as Array<Record<string, unknown>>) || []),
      ...convertedMetadata,
    ];
    if (body.slug !== undefined) document.settings["codeWorkspace.name"] = body.slug.trim();
    if (body.description !== undefined)
      document.settings["codeWorkspace.description"] = body.description;
    document.folders.sort(
      (a, b) =>
        selected.findIndex((item) => item.repo.alias === a.name) -
        selected.findIndex((item) => item.repo.alias === b.name),
    );
    write();
    for (const mount of removed)
      log("已移除挂载 " + mount.mount_alias + "；本地目录保留：" + mount.folder_path);
    log("Workspace 已更新，需求与版本将使用新的仓库关联");
    return { workspaceId: id };
  } catch (error) {
    log("操作未全部完成，已产生的本地资源和已切换的分支会保留；请根据日志处理后重试");
    throw error;
  } finally {
    fs.rmSync(generated, { force: true });
  }
}
