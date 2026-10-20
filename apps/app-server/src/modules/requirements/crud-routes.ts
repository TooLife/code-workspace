import type { RepositoryMode } from "@code-workspace/contracts";
import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { now } from "../../shared/time.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { viewerParent } from "../accounts/service.ts";
import { requirementVersions } from "../releases/queries.ts";
import { validGitRef } from "../repositories/validation.ts";
import {
  attachRequirementWorkspaces,
  busyRequirementJob,
  publishedRequirementVersion,
  requirementDetail,
} from "./queries.ts";
export function registerRequirementCrudRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.get("/api/requirements", async (request) => {
    const context = contexts.current();
    const { db } = context;
    const root = viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    const aliasesByRequirement = new Map<string, string[]>();
    for (const mount of db
      .prepare(
        "SELECT w.requirement_id AS requirementId, wr.mount_alias AS alias FROM workspace_repositories wr JOIN workspaces w ON w.id = wr.workspace_id WHERE w.requirement_id IS NOT NULL ORDER BY wr.sort_order, wr.mount_alias",
      )
      .all() as Array<{ requirementId: string; alias: string }>) {
      const aliases = aliasesByRequirement.get(mount.requirementId) ?? [];
      if (mount.alias && !aliases.includes(mount.alias)) aliases.push(mount.alias);
      aliasesByRequirement.set(mount.requirementId, aliases);
    }
    return attachRequirementWorkspaces(
      db,
      db
        .prepare(
          `
      SELECT r.id, r.key, r.title, r.content_md AS contentMd, r.updated_at AS updatedAt, r.created_at AS createdAt,
        (SELECT COUNT(DISTINCT er.repository_id) FROM effective_requirement_repositories er WHERE er.requirement_id = r.id) AS repositoryCount,
        (SELECT COUNT(*) FROM acceptance_items ai WHERE ai.requirement_id = r.id) AS acceptanceCount
      FROM requirements r
      WHERE r.id NOT IN (SELECT id FROM archived_requirements)
      ORDER BY r.created_at ASC, r.rowid ASC
    `,
        )
        .all() as JsonObject[],
      root,
    )
      .map((requirement) => ({
        ...requirement,
        workspaceRepositories: aliasesByRequirement.get(String(requirement.id)) ?? [],
        versions: requirementVersions(db, String(requirement.id)),
      }))
      .sort((a, b) => {
        const left = a.versions[0];
        const right = b.versions[0];
        if (!left || !right) return left ? -1 : right ? 1 : 0;
        return (
          String(left.releaseDate || "9999").localeCompare(String(right.releaseDate || "9999")) ||
          String(left.name).localeCompare(String(right.name), "zh-CN", { numeric: true })
        );
      });
  });

  app.get("/api/requirements/:id", async (request, reply) => {
    const context = contexts.current();
    const { db } = context;
    const detail = requirementDetail(
      db,
      (request.params as { id: string }).id,
      viewerParent(db, requestUserId(request as { userId?: string }), context.parent),
    );
    return detail ?? reply.code(404).send({ error: "需求不存在" });
  });

  app.post("/api/requirements", async (request, reply) => {
    const { db } = contexts.forWrite();
    const body = request.body as {
      key?: string;
      title?: string;
      contentMd?: string;
      acceptanceItems?: Array<{ content: string }>;
      repositories?: Array<{
        repositoryId: string;
        branch: string;
        fromRef?: string;
        mode?: RepositoryMode;
        subpath?: string;
      }>;
    };
    if (!body.key?.trim() || !body.title?.trim())
      return reply.code(400).send({ error: "需求编号和标题不能为空" });
    if (
      (body.repositories ?? []).some(
        (repo) =>
          !validGitRef(repo.branch) || !["worktree", "checkout"].includes(repo.mode ?? "worktree"),
      )
    ) {
      return reply.code(400).send({ error: "仓库分支或挂载模式无效" });
    }
    const id = randomUUID();
    const timestamp = now();
    try {
      db.transaction(() => {
        db.prepare(
          "INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(id, body.key!.trim(), body.title!.trim(), body.contentMd ?? "", timestamp, timestamp);
        (body.acceptanceItems ?? []).forEach((item, index) =>
          db
            .prepare(
              "INSERT INTO acceptance_items(id, requirement_id, content, sort_order) VALUES (?, ?, ?, ?)",
            )
            .run(randomUUID(), id, item.content, index),
        );
        (body.repositories ?? []).forEach((repo) =>
          db
            .prepare(
              `
          INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
            )
            .run(
              id,
              repo.repositoryId,
              repo.branch,
              repo.fromRef ?? "",
              repo.mode ?? "worktree",
              repo.subpath ?? "",
            ),
        );
      })();
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    return reply
      .code(201)
      .send(
        requirementDetail(
          db,
          id,
          viewerParent(
            db,
            requestUserId(request as { userId?: string }),
            contexts.forWrite().parent,
          ),
        ),
      );
  });

  app.patch("/api/requirements/:id", async (request, reply) => {
    const context = contexts.forWrite();
    const { db } = context;
    const { id } = request.params as { id: string };
    const root = viewerParent(db, requestUserId(request as { userId?: string }), context.parent);
    if (!requirementDetail(db, id, root)) return reply.code(404).send({ error: "需求不存在" });
    const body = request.body as {
      key?: string;
      title?: string;
      contentMd?: string;
      acceptanceItems?: Array<{ id?: string; content: string; checked?: boolean }>;
      repositories?: Array<{
        repositoryId: string;
        branch: string;
        fromRef?: string;
        mode?: RepositoryMode;
        subpath?: string;
      }>;
    };
    if (
      (body.repositories ?? []).some(
        (repo) =>
          !validGitRef(repo.branch) || !["worktree", "checkout"].includes(repo.mode ?? "worktree"),
      )
    ) {
      return reply.code(400).send({ error: "仓库分支或挂载模式无效" });
    }
    try {
      db.transaction(() => {
        const current = db.prepare("SELECT * FROM requirements WHERE id = ?").get(id) as JsonObject;
        db.prepare(
          "UPDATE requirements SET key = ?, title = ?, content_md = ?, updated_at = ? WHERE id = ?",
        ).run(
          body.key ?? current.key,
          body.title ?? current.title,
          body.contentMd ?? current.content_md,
          now(),
          id,
        );
        if (body.repositories) {
          db.prepare("DELETE FROM requirement_repositories WHERE requirement_id = ?").run(id);
          body.repositories.forEach((repo) =>
            db
              .prepare(
                `
            INSERT INTO requirement_repositories(requirement_id, repository_id, branch, from_ref, mode, subpath)
            VALUES (?, ?, ?, ?, ?, ?)
          `,
              )
              .run(
                id,
                repo.repositoryId,
                repo.branch,
                repo.fromRef ?? "",
                repo.mode ?? "worktree",
                repo.subpath ?? "",
              ),
          );
        }
        if (body.acceptanceItems) {
          db.prepare("DELETE FROM acceptance_items WHERE requirement_id = ?").run(id);
          body.acceptanceItems.forEach((item, index) =>
            db
              .prepare(
                `
            INSERT INTO acceptance_items(id, requirement_id, content, checked_at, checked_by, sort_order)
            VALUES (?, ?, ?, ?, ?, ?)
          `,
              )
              .run(
                item.id ?? randomUUID(),
                id,
                item.content,
                item.checked ? now() : null,
                item.checked ? "local-user" : null,
                index,
              ),
          );
        }
      })();
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    return requirementDetail(db, id, root);
  });

  app.delete("/api/requirements/:id", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const requirement = db.prepare("SELECT id, key FROM requirements WHERE id = ?").get(id) as
      { id: string; key: string } | undefined;
    if (!requirement) return reply.code(404).send({ error: "需求不存在" });
    if ((request.body as { confirmation?: string } | null)?.confirmation !== requirement.key) {
      return reply.code(400).send({ error: "请输入完整需求编号确认删除" });
    }
    const published = publishedRequirementVersion(db, id);
    if (published)
      return reply.code(409).send({ error: "已发布批次 " + published.name + " 不能删除需求" });
    if (busyRequirementJob(db, id))
      return reply.code(409).send({ error: "请等待后台任务结束后再删除" });
    const localWorkspace = db
      .prepare("SELECT id FROM workspaces WHERE requirement_id = ? AND kind = 'local'")
      .get(id) as { id: string } | undefined;
    db.transaction(() => {
      db.prepare("DELETE FROM workspaces WHERE requirement_id = ? AND kind = 'virtual'").run(id);
      db.prepare("DELETE FROM requirements WHERE id = ?").run(id);
    })();
    return { deleted: true, workspaceRetained: Boolean(localWorkspace) };
  });
}
