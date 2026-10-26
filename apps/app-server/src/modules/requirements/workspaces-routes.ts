import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { now } from "../../shared/time.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { claimCreator, viewerParent } from "../accounts/service.ts";
import { validGitRef } from "../repositories/validation.ts";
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
        "INSERT INTO workspaces(id, slug, workspace_file, description, mtime, requirement_id, snapshot_json, updated_at, kind) VALUES (?, ?, ?, ?, ?, ?, '{}', ?, 'virtual') ON CONFLICT(id) DO UPDATE SET definition_revision=workspaces.definition_revision+1,slug=excluded.slug, description=excluded.description, mtime=excluded.mtime, updated_at=excluded.updated_at",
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
}
