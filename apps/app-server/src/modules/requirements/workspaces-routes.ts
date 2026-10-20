import type { RepositoryMode } from "@code-workspace/contracts";
import { validateWorkspaceSlug } from "@code-workspace/core";
import {
  createWorkspace,
  isForeignAbsolutePath,
  workspaceLocalFile,
} from "@code-workspace/runtime";
import { type FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { now } from "../../shared/time.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { claimCreator, userParent, viewerParent } from "../accounts/service.ts";
import { existingMountFolder } from "../commits/service.ts";
import { ensureRepositorySource } from "../repositories/source.ts";
import { validGitRef } from "../repositories/validation.ts";
import { accountWorkspaceFile, writableRoot } from "../workspaces/paths.ts";
import { requirementDetail } from "./queries.ts";
export function registerRequirementWorkspacesRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.post("/api/requirements/:id/virtual-workspace", async (request, reply) => {
    const context = contexts.forWrite();
    const { db } = context;
    const { id } = request.params as { id: string };
    const root = viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    const requirement = requirementDetail(db, id, root);
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as {
      name?: string;
      description?: string;
      repositories?: Array<{ repositoryId?: string; branch?: string; mode?: string }>;
    };
    if (
      !body?.name?.trim() ||
      body.name.length > 160 ||
      !Array.isArray(body.repositories) ||
      !body.repositories.length ||
      body.repositories.length > 100
    )
      return reply.code(400).send({ error: "请填写名称并选择 1 至 100 个仓库分支" });
    if (body.description !== undefined && typeof body.description !== "string")
      return reply.code(400).send({ error: "Workspace 描述格式无效" });
    const sameName = db
      .prepare("SELECT id, kind, requirement_id FROM workspaces WHERE slug = ?")
      .get(body.name.trim()) as
      { id: string; kind: string; requirement_id: string | null } | undefined;
    if (sameName && !(sameName.kind === "virtual" && sameName.requirement_id === id))
      return reply.code(409).send({ error: "该 Workspace 名称已存在，请换一个名称" });
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
        )
        .get(id)
    )
      return reply.code(409).send({ error: "Workspace 正在创建，请等待完成" });
    const rows: Array<{ repositoryId: string; alias: string; branch: string; mode: string }> = [];
    const seen = new Set<string>();
    for (const row of body.repositories) {
      const registered = row?.repositoryId
        ? (db.prepare("SELECT id, alias FROM repositories WHERE id = ?").get(row.repositoryId) as
            { id: string; alias: string } | undefined)
        : undefined;
      const branch = row?.branch?.trim() || "";
      const mode =
        row?.mode === "checkout"
          ? "checkout"
          : row?.mode && row.mode !== "worktree"
            ? ""
            : "worktree";
      if (
        !registered ||
        !/^[A-Za-z0-9._-]+$/.test(registered.alias) ||
        !validGitRef(branch) ||
        !mode
      )
        return reply.code(400).send({ error: "请从已有仓库中选择并填写有效分支" });
      const key = registered.id + "\0" + branch;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ repositoryId: registered.id, alias: registered.alias, branch, mode });
    }
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
        )
        .get(id)
    )
      return reply.code(409).send({ error: "Workspace 正在加载到本地，请等待完成后编辑" });
    const workspaceId = sameName?.id || randomUUID();
    db.transaction(() => {
      const timestamp = now();
      const description =
        typeof body.description === "string" ? body.description : requirement.title;
      db.prepare(
        "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 'virtual') ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, description=excluded.description, mtime=excluded.mtime, updated_at=excluded.updated_at",
      ).run(
        workspaceId,
        body.name!.trim(),
        "virtual:" + workspaceId,
        description,
        Date.now(),
        id,
        timestamp,
      );
      db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(workspaceId);
      rows.forEach((row, index) => {
        db.prepare(
          "INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, '', ?, '', ?, 0, ?)",
        ).run(workspaceId, row.repositoryId, row.alias, row.branch, row.mode, index);
      });
      db.prepare("UPDATE requirements SET updated_at = ? WHERE id = ?").run(timestamp, id);
      claimCreator(db, workspaceId, (request as { userId?: string }).userId);
    })();
    return reply.code(sameName ? 200 : 201).send(requirementDetail(db, id, root));
  });

  app.put("/api/requirements/:id/workspace", async (request, reply) => {
    const context = contexts.forWrite();
    const { db } = context;
    const { id } = request.params as { id: string };
    const root = viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    const { workspaceId } = request.body as { workspaceId?: string };
    if (!requirementDetail(db, id, root)) return reply.code(404).send({ error: "需求不存在" });
    const workspace = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(workspaceId ?? "") as
      JsonObject | undefined;
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在，请先导入" });
    if (workspace.requirement_id && workspace.requirement_id !== id)
      return reply.code(409).send({ error: "该 Workspace 已关联其他需求" });
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
        )
        .get(id)
    )
      return reply.code(409).send({ error: "该需求正在创建 Workspace，请等待完成" });
    db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(id, workspaceId);
    return requirementDetail(db, id, root);
  });

  app.post("/api/requirements/:id/workspace", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, queue, parent } = context;
    const { id } = request.params as { id: string };
    const userId = requestUserId(request as { userId?: string });
    const accountRoot = userId ? userParent(db, userId) : parent;
    const root = writableRoot(accountRoot, parent);
    const requirement = requirementDetail(db, id, root) as JsonObject | undefined;
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as {
      materialize?: boolean;
      sourceWorkspaceId?: string;
      slug?: string;
      description?: string;
      repositories?: Array<{
        repositoryId: string;
        branch: string;
        fromRef?: string;
        mode?: RepositoryMode;
        subpath?: string;
      }>;
    };
    const linked = db
      .prepare("SELECT id, slug, kind, workspace_file FROM workspaces WHERE requirement_id = ?")
      .all(id) as Array<{ id: string; slug: string; kind: string; workspace_file: string }>;
    const localForViewer = (item: { workspace_file: string; slug: string }) =>
      Boolean(accountRoot) &&
      !isForeignAbsolutePath(accountRoot) &&
      Boolean(workspaceLocalFile(accountRoot, item.workspace_file, item.slug));
    const source = body.sourceWorkspaceId
      ? linked.find((item) => item.id === body.sourceWorkspaceId)
      : body.materialize
        ? linked.find((item) => !localForViewer(item))
        : undefined;
    if (body.materialize && (!source || localForViewer(source)))
      return reply.code(409).send({ error: "请选择当前账号工作台根目录中尚未挂载的 Workspace" });
    const slug = String(body.slug || source?.slug || String(requirement.key).toLowerCase());
    if (!validateWorkspaceSlug(slug)) return reply.code(400).send({ error: "Workspace slug 无效" });
    let repositories = requirement.repositories as Array<JsonObject>;
    if (body.repositories) {
      if (
        !Array.isArray(body.repositories) ||
        new Set(body.repositories.map((r) => r.repositoryId)).size !== body.repositories.length
      )
        return reply.code(400).send({ error: "仓库选择无效或重复" });
      repositories = [];
      for (const selected of body.repositories) {
        const repo = db
          .prepare(
            "SELECT id, alias, canonical_path AS path, remote_url AS remoteUrl FROM repositories WHERE id = ?",
          )
          .get(selected.repositoryId) as JsonObject | undefined;
        const mode = selected.mode ?? "worktree";
        const branch = (
          selected.branch ||
          (mode === "checkout" ? selected.fromRef : "") ||
          ""
        ).trim();
        const fromRef = (selected.fromRef || "").trim();
        const subpath = (selected.subpath || "").trim();
        if (
          !repo ||
          !validGitRef(branch) ||
          (fromRef && !validGitRef(fromRef)) ||
          !["worktree", "checkout"].includes(mode) ||
          subpath.split(/[\\/]/).includes("..") ||
          path.isAbsolute(subpath) ||
          path.win32.isAbsolute(subpath) ||
          subpath.includes("\0")
        )
          return reply.code(400).send({ error: "请选择有效仓库、分支、From 和相对 Subpath" });
        repositories.push({
          ...repo,
          repositoryId: selected.repositoryId,
          branch,
          fromRef,
          mode,
          subpath,
        });
      }
    }
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
        )
        .get(id)
    )
      return reply.code(409).send({ error: "该需求已有创建任务，请等待完成" });
    if (!repositories.length)
      return reply.code(400).send({ error: "创建 Workspace 前至少关联一个仓库" });
    const occupied = db
      .prepare("SELECT id, requirement_id FROM workspaces WHERE slug = ?")
      .get(slug) as { id: string; requirement_id: string | null } | undefined;
    if (occupied && occupied.id !== source?.id)
      return reply.code(409).send({
        error:
          occupied.requirement_id && occupied.requirement_id !== id
            ? "该 Workspace 已关联其他需求"
            : "该 Workspace 名称已存在，请换一个名称",
      });
    if (
      repositories.some((repo) => {
        const repoPath = String(repo.path || "");
        const available =
          Boolean(repoPath) && !isForeignAbsolutePath(repoPath) && fs.existsSync(repoPath);
        return !available && !String(repo.remoteUrl || "").trim();
      })
    )
      return reply.code(400).send({
        error:
          "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址",
      });
    const materialize = body.materialize === true;
    const input = { requirementId: id, slug };
    if (materialize && isForeignAbsolutePath(accountRoot)) {
      const workspaceFile = accountWorkspaceFile(accountRoot, slug);
      const workspaceId = randomUUID();
      const timestamp = now();
      const jobId = queue.create("workspace.create", input, async (log) => {
        log("按当前账号的工作台根目录登记本地 Workspace");
        db.transaction(() => {
          db.prepare(
            "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind, created_by) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 'local', ?)",
          ).run(
            workspaceId,
            slug,
            workspaceFile,
            String(body.description ?? requirement.title),
            Date.now(),
            id,
            timestamp,
            userId || null,
          );
          repositories.forEach((repo, index) => {
            const folderPath = existingMountFolder(
              db,
              String(repo.repositoryId),
              String(repo.branch),
              "",
            );
            db.prepare(
              "INSERT INTO workspace_repositories(workspace_id, repository_id, mount_alias, folder_path, branch, from_ref, mode, path_exists, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).run(
              workspaceId,
              repo.repositoryId,
              repo.alias,
              folderPath,
              repo.branch,
              repo.fromRef || "",
              repo.mode || "worktree",
              folderPath ? 1 : 0,
              index,
            );
          });
        })();
        return { workspaceId, slug, workspace: workspaceFile };
      });
      return reply.code(202).send({ jobId });
    }
    const targetDirectory = path.join(root, "cw-" + slug);
    if (materialize && fs.existsSync(targetDirectory))
      return reply
        .code(409)
        .send({ error: "目标目录已存在，请换一个 Workspace 名称，避免覆盖现有资源" });
    const jobId = queue.create("workspace.create", input, async (log) => {
      for (const repo of repositories)
        repo.path = await ensureRepositorySource(
          root,
          {
            id: String(repo.repositoryId),
            alias: String(repo.alias),
            path: String(repo.path || ""),
            remoteUrl: String(repo.remoteUrl || ""),
          },
          log,
        );
      if (materialize) {
        if (fs.existsSync(targetDirectory)) throw new Error("目标目录已存在，请更换名称后重试");
        const git = (cwd: string, args: string[]) =>
          new Promise<string>((resolve, reject) => {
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
            );
          });
        for (const repo of repositories) {
          const source = String(repo.path);
          log("准备仓库 " + repo.alias + "，分支 " + repo.branch);
          const remotes = await git(source, ["remote"]);
          if (remotes.split("\n").includes("origin")) {
            log("拉取 " + repo.alias + " 的远端分支");
            await git(source, ["fetch", "origin", "--prune"]);
          }
          let ref = "refs/remotes/origin/" + repo.branch;
          try {
            await git(source, ["rev-parse", "--verify", ref + "^{commit}"]);
          } catch {
            ref = "refs/heads/" + repo.branch;
            try {
              await git(source, ["rev-parse", "--verify", ref + "^{commit}"]);
            } catch {
              throw new Error(
                String(repo.alias) + " 不存在分支 " + repo.branch + "，未创建替代分支",
              );
            }
          }
          repo.fromRef = ref;
        }
      }
      const result = await createWorkspace(
        {
          parent: root,
          slug,
          description: String(body.description ?? requirement.title),
          repositories: repositories.map((repo) => ({
            alias: String(repo.alias),
            sourcePath: String(repo.path),
            branch: String(repo.branch),
            fromBranch: String(repo.fromRef || ""),
            mode: String(repo.mode || "worktree") as RepositoryMode,
            subpath: String(repo.subpath || ""),
          })),
        },
        log,
      );
      const indexed = context.reindex().workspaces.find((workspace) => workspace.slug === slug);
      if (!indexed) throw new Error("Workspace 已创建，但重新索引未发现对应文件");
      db.transaction(() => {
        const others = db
          .prepare("SELECT id FROM workspaces WHERE requirement_id = ? AND id != ?")
          .all(id, source?.id || "") as Array<{ id: string }>;
        if (!others.length) {
          db.prepare("DELETE FROM requirement_repositories WHERE requirement_id = ?").run(id);
          for (const repo of repositories)
            db.prepare(
              "INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath) VALUES (?, ?, ?, ?, ?, ?)",
            ).run(
              id,
              repo.repositoryId,
              repo.branch,
              repo.fromRef || "",
              repo.mode || "worktree",
              repo.subpath || "",
            );
        }
        if (materialize && source) {
          const current = db
            .prepare(
              "SELECT requirement_id, kind, slug, workspace_file FROM workspaces WHERE id = ?",
            )
            .get(source.id) as JsonObject | undefined;
          if (
            !current ||
            current.requirement_id !== id ||
            workspaceLocalFile(
              root,
              String(current.workspace_file || ""),
              String(current.slug || ""),
            )
          )
            throw new Error("虚拟 Workspace 关联已变化，请重新绑定生成的本地 Workspace");
          if (current.kind === "virtual") {
            db.prepare("DELETE FROM workspace_repositories WHERE workspace_id = ?").run(source.id);
            db.prepare("DELETE FROM workspaces WHERE id = ?").run(source.id);
          }
        }
        db.prepare("UPDATE workspaces SET requirement_id = ? WHERE id = ?").run(id, indexed.id);
      })();
      claimCreator(db, indexed.id, userId);
      return { ...result, workspaceId: indexed.id };
    });
    return reply.code(202).send({ jobId });
  });
}
