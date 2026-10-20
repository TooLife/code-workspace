import type { RepositoryMode } from "@code-workspace/contracts";
import { validateWorkspaceSlug } from "@code-workspace/core";
import { createWorkspace } from "@code-workspace/runtime";
import { type FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { claimCreator, creatorName, userParent, viewerParent } from "../accounts/service.ts";
import { archiveState } from "../archive/routes.ts";
import { ensureRepositorySource } from "../repositories/source.ts";
import { parseSelectedRepositories } from "../repositories/validation.ts";
import { requirementBindError, requirementDetail } from "../requirements/queries.ts";
import { presentedWorkspace, writableRoot } from "./paths.ts";
import { workspaceRepositories } from "./queries.ts";
export function registerWorkspaceRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/workspaces", async (request) => {
    const context = contexts.forWrite();
    const { db } = context;
    context.reindex();
    const query = request.query as { q?: string; includeArchived?: string };
    const rows = db
      .prepare(
        "SELECT w.*, r.key AS requirement_key, r.title AS requirement_title FROM workspaces w LEFT JOIN requirements r ON r.id=w.requirement_id WHERE (? = 1 OR w.id NOT IN (SELECT id FROM archived_workspaces)) ORDER BY w.mtime DESC",
      )
      .all(query.includeArchived === "true" ? 1 : 0) as JsonObject[];
    const needle = (query.q ?? "").trim().toLowerCase();
    viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    return rows
      .map((row) => ({
        id: row.id,
        archivedAt: archiveState(db, "workspaces", String(row.id)),
        slug: row.slug,
        ...presentedWorkspace(String(row.workspace_file || "")),
        description: row.description,
        mtimeMs: row.mtime,
        requirementId: row.requirement_id,
        requirementKey: row.requirement_key ?? null,
        requirementTitle: row.requirement_title ?? null,
        creatorName: creatorName(db, row.created_by),
        repositories: workspaceRepositories(db, String(row.id)),
      }))
      .filter((row) => !needle || JSON.stringify(row).toLowerCase().includes(needle));
  });

  app.post("/api/workspaces", async (request, reply) => {
    const context = contexts.forWrite();
    const { db, queue, parent } = context;
    const body = request.body as {
      slug?: string;
      description?: string;
      requirementId?: string;
      repositories?: Array<{
        repositoryId: string;
        branch: string;
        fromRef?: string;
        mode?: RepositoryMode;
        subpath?: string;
      }>;
    };
    const slug = String(body.slug || "").trim();
    const requirementId = typeof body.requirementId === "string" ? body.requirementId.trim() : "";
    if (body.requirementId !== undefined && typeof body.requirementId !== "string")
      return reply.code(400).send({ error: "需求关联格式无效" });
    if (!validateWorkspaceSlug(slug)) return reply.code(400).send({ error: "Workspace slug 无效" });
    const userId = (request as { userId?: string }).userId;
    const root = writableRoot(userId ? userParent(db, userId) : parent, parent);
    const parsed = parseSelectedRepositories(db, body.repositories);
    if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
    if (requirementId) {
      const bind = requirementBindError(db, requirementId);
      if (bind) return reply.code(bind.status).send({ error: bind.error });
      if (
        db
          .prepare(
            "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
          )
          .get(requirementId)
      )
        return reply.code(409).send({ error: "该需求正在创建 Workspace，请等待完成" });
    }
    if (
      db
        .prepare(
          "SELECT id FROM jobs WHERE kind = 'workspace.create' AND state IN ('pending', 'running') AND json_extract(input_json, '$.slug') = ?",
        )
        .get(slug)
    )
      return reply.code(409).send({ error: "该 Workspace 正在创建，请等待完成" });
    if (
      db.prepare("SELECT id FROM workspaces WHERE slug = ?").get(slug) ||
      fs.existsSync(path.join(root, "cw-" + slug))
    )
      return reply.code(409).send({ error: "该 Workspace 名称已存在，请换一个名称" });
    const jobId = queue.create(
      "workspace.create",
      { slug, requirementId: requirementId || undefined },
      async (log) => {
        const repositories: Array<JsonObject & { sourcePath: string }> = [];
        for (const repo of parsed.repositories)
          repositories.push({
            ...repo,
            sourcePath: await ensureRepositorySource(
              root,
              {
                id: String(repo.id),
                alias: String(repo.alias),
                path: String(repo.path || ""),
                remoteUrl: String(repo.remoteUrl || ""),
              },
              log,
            ),
          });
        const result = await createWorkspace(
          {
            parent: root,
            slug,
            description: String(body.description || ""),
            repositories: repositories.map((repo) => ({
              alias: String(repo.alias),
              sourcePath: String(repo.sourcePath),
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
        if (requirementId) {
          const bind = requirementBindError(db, requirementId);
          if (bind) throw new Error(bind.error);
          db.prepare("UPDATE workspaces SET requirement_id=? WHERE id=?").run(
            requirementId,
            indexed.id,
          );
        }
        claimCreator(db, indexed.id, userId);
        return { ...result, workspaceId: indexed.id };
      },
    );
    return reply.code(202).send({ jobId });
  });

  app.get("/api/workspaces/:id", async (request, reply) => {
    const context = contexts.current();
    const { db } = context;
    const { id } = request.params as { id: string };
    const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      JsonObject | undefined;
    if (!row) return reply.code(404).send({ error: "Workspace 不存在" });
    const root = viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    return {
      id: row.id,
      archivedAt: archiveState(db, "workspaces", String(row.id)),
      slug: row.slug,
      ...presentedWorkspace(String(row.workspace_file || "")),
      description: row.description,
      mtimeMs: row.mtime,
      requirementId: row.requirement_id,
      requirement: row.requirement_id
        ? requirementDetail(db, String(row.requirement_id), root)
        : null,
      creatorName: creatorName(db, row.created_by),
      repositories: workspaceRepositories(db, String(row.id)),
    };
  });
}
