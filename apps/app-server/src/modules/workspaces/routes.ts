import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { creatorName, viewerParent } from "../accounts/service.ts";
import { archiveState } from "../archive/routes.ts";
import { requirementDetail } from "../requirements/queries.ts";
import { presentedWorkspace } from "./paths.ts";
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
        definitionRevision: row.definition_revision,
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
      definitionRevision: row.definition_revision,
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
