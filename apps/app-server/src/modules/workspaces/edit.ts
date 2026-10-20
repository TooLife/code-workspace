import type { RepositoryMode } from "@code-workspace/contracts";
import {
  createWorkspace,
  localWorkspaceMounted,
  workspaceLocalFile,
} from "@code-workspace/runtime";
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { viewerParent } from "../accounts/service.ts";
import { ensureRepositorySource } from "../repositories/source.ts";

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

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()),
    ),
  );
}

async function resolveFromRef(source: string, alias: string, value: string): Promise<string> {
  const ref = value.trim();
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

export function registerWorkspaceEditing(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.put("/api/workspaces/:id/repositories", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, queue, parent } = context;
    const { id } = request.params as { id: string };
    const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | {
          workspace_file: string;
          kind: string;
          requirement_id: string | null;
          slug: string;
          description: string;
        }
      | undefined;
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
    const body = request.body as {
      repositories?: Selection[];
      slug?: string;
      description?: string;
    };
    const viewRoot = viewerParent(db, (request as { userId?: string }).userId, parent);
    const localFile = workspaceLocalFile(viewRoot, workspace.workspace_file, workspace.slug);
    if (!localFile && localWorkspaceMounted(workspace.workspace_file))
      return reply.code(409).send({ error: "这个 Workspace 不在当前账号的工作台根目录里" });
    const recordOnly = !localFile;
    if (
      body?.slug !== undefined &&
      (typeof body.slug !== "string" ||
        (recordOnly
          ? !body.slug.trim() || body.slug.trim().length > 80
          : !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(body.slug.trim())))
    )
      return reply.code(400).send({ error: "Workspace 名称格式无效" });
    if (body?.description !== undefined && typeof body.description !== "string")
      return reply.code(400).send({ error: "Workspace 描述格式无效" });
    if (
      !Array.isArray(body?.repositories) ||
      body.repositories.length > 100 ||
      new Set(body.repositories.map((r) => r?.repositoryId)).size !== body.repositories.length
    )
      return reply.code(400).send({ error: "仓库清单无效或重复" });
    const busy = db
      .prepare(
        "SELECT id FROM jobs WHERE state IN ('pending', 'running') AND (json_extract(input_json, '$.workspaceId') = ? OR (? IS NOT NULL AND json_extract(input_json, '$.requirementId') = ?))",
      )
      .get(id, workspace.requirement_id, workspace.requirement_id);
    if (busy) return reply.code(409).send({ error: "Workspace 已有运行中的任务，请等待完成" });
    const mounts = db
      .prepare("SELECT * FROM workspace_repositories WHERE workspace_id = ? ORDER BY sort_order")
      .all(id) as Mount[];
    if (new Set(mounts.map((m) => m.repository_id)).size !== mounts.length)
      return reply
        .code(409)
        .send({ error: "该 Workspace 同一仓库有多个挂载，请先在 IDE 中调整，避免误改" });
    const selected: Array<Selection & { repo: Repository; mount?: Mount }> = [];
    for (const item of body.repositories) {
      if (!item || typeof item.branch !== "string" || !item.branch.trim())
        return reply.code(400).send({ error: "请选择仓库并填写分支" });
      if (item.branchAction && !["existing", "create"].includes(item.branchAction))
        return reply.code(400).send({ error: "无效的分支操作" });
      if (item.fromRef !== undefined && typeof item.fromRef !== "string")
        return reply.code(400).send({ error: "From Branch 格式无效" });
      if (
        item.branchAction === "create" &&
        (typeof item.fromRef !== "string" || !item.fromRef.trim())
      )
        return reply.code(400).send({ error: "创建新分支必须填写 From Branch" });
      const repo = db
        .prepare(
          "SELECT id, alias, canonical_path, subpath, remote_url FROM repositories WHERE id = ?",
        )
        .get(item.repositoryId) as Repository | undefined;
      if (!repo || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo.alias))
        return reply.code(400).send({ error: "仓库不存在或名称不适用于本地挂载" });
      if (item.mode && !["checkout", "worktree"].includes(item.mode))
        return reply.code(400).send({ error: "无效的创建模式" });
      const mount = mounts.find((m) => m.repository_id === repo.id);
      selected.push({ ...item, branch: item.branch.trim(), repo, mount });
    }
    if (recordOnly) {
      const jobId = queue.create(
        "workspace.update",
        { workspaceId: id, requirementId: workspace.requirement_id },
        async (log) => {
          db.transaction(() => {
            const current = db
              .prepare("SELECT workspace_file FROM workspaces WHERE id = ?")
              .get(id) as { workspace_file: string } | undefined;
            if (!current || workspaceLocalFile(viewRoot, current.workspace_file, workspace.slug))
              throw new Error("Workspace 状态已变化，请刷新后重试");
            db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(id);
            selected.forEach((item, index) => {
              const folderPath = workspace.kind === "local" ? item.mount?.folder_path || "" : "";
              db.prepare(
                "INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
              ).run(
                id,
                item.repo.id,
                item.repo.alias,
                folderPath,
                item.branch,
                item.fromRef?.trim() || "",
                item.mode || "worktree",
                index,
              );
            });
            db.prepare(
              "UPDATE workspaces SET slug = ?, description = ?, mtime = ?, updated_at = ? WHERE id = ?",
            ).run(
              body.slug?.trim() ?? workspace.slug,
              body.description ?? workspace.description,
              Date.now(),
              new Date().toISOString(),
              id,
            );
          })();
          log("虚拟 Workspace 已更新；仅保存登记信息，未创建本地资源或操作 Git 分支");
          return { workspaceId: id };
        },
      );
      return reply.code(202).send({ jobId });
    }
    const file = localFile;
    let baseline: string;
    let document: {
      folders: Array<{ name?: string; path?: string }>;
      settings?: Record<string, unknown>;
      [key: string]: unknown;
    };
    try {
      baseline = fs.readFileSync(file, "utf8");
      document = JSON.parse(baseline);
      if (!Array.isArray(document.folders)) throw new Error("Missing folders");
    } catch {
      return reply.code(400).send({ error: "Workspace 文件无法读取，需要有效的 JSON 配置" });
    }
    const changingMode = (item: Selection & { mount?: Mount }) =>
      Boolean(item.mount && item.mode && item.mode !== item.mount.mode);
    const directory = path.dirname(file);
    const jobId = queue.create(
      "workspace.update",
      { workspaceId: id, requirementId: workspace.requirement_id },
      async (log) => {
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
              source = await ensureRepositorySource(
                parent,
                {
                  id: item.repo.id,
                  alias: item.repo.alias,
                  path: item.repo.canonical_path,
                  remoteUrl: item.repo.remote_url,
                },
                log,
              );
              item.repo.canonical_path = source;
            }
            await git(source, ["check-ref-format", "--branch", item.branch]);
            if (item.branchAction) {
              if ((await git(source, ["remote"])).split("\n").includes("origin")) {
                log("刷新远端分支：" + item.repo.alias);
                await git(source, ["fetch", "origin"]);
              }
              let exists = false;
              for (const ref of [
                "refs/heads/" + item.branch,
                "refs/remotes/origin/" + item.branch,
              ]) {
                try {
                  await git(source, ["show-ref", "--verify", ref]);
                  exists = true;
                } catch {}
              }
              if (item.branchAction === "create" && exists)
                throw new Error(item.repo.alias + " 的目标分支已存在，请选择使用已有分支");
              if (item.branchAction === "existing" && !exists)
                throw new Error(
                  item.repo.alias + " 不存在目标分支，请选择创建新分支并指定 From Branch",
                );
            }
            if (item.fromRef)
              item.fromRef = await resolveFromRef(source, item.repo.alias, item.fromRef);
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
                await git(mount.folder_path, ["checkout", "-b", item.branch, item.fromRef!]);
              } else {
                try {
                  await git(mount.folder_path, [
                    "show-ref",
                    "--verify",
                    "refs/heads/" + item.branch,
                  ]);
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
            const oldRoot = fs.realpathSync(
              await git(mount.folder_path, ["rev-parse", "--show-toplevel"]),
            );
            const subpath = path.relative(oldRoot, fs.realpathSync(mount.folder_path));
            if (subpath.split(path.sep).includes("..") || path.isAbsolute(subpath))
              throw new Error("挂载子目录不适合自动转换");
            const conversionDirectory = path.join(directory, ".workbench-mounts", randomUUID());
            log(
              "转换挂载方式：" + mount.mount_alias + " → " + item.mode + "；原目录保留：" + oldRoot,
            );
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
                path: path.relative(directory, path.resolve(conversionDirectory, folder.path)),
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
            ...metadata.filter(
              (entry) => !replaced.some((mount) => mount.mount_alias === entry.alias),
            ),
            ...((added?.settings["codeWorkspace.repos"] as Array<Record<string, unknown>>) || []),
            ...convertedMetadata,
          ];
          if (body.slug !== undefined) document.settings["codeWorkspace.name"] = body.slug.trim();
          if (body.description !== undefined)
            document.settings["codeWorkspace.description"] = body.description;
          write();
          for (const mount of removed)
            log("已移除挂载 " + mount.mount_alias + "；本地目录保留：" + mount.folder_path);
          context.reindex();
          log("Workspace 已更新，需求与版本将使用新的仓库关联");
          return { workspaceId: id };
        } catch (error) {
          log("操作未全部完成，已产生的本地资源和已切换的分支会保留；请根据日志处理后重试");
          context.reindex();
          throw error;
        } finally {
          fs.rmSync(generated, { force: true });
        }
      },
    );
    return reply.code(202).send({ jobId });
  });
}
