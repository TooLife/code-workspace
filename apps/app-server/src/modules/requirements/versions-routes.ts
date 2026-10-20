import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { type JsonObject } from "../../shared/json.ts";
import { now } from "../../shared/time.ts";
import { versionOwnershipError } from "../releases/queries.ts";
export function registerRequirementVersionsRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.post("/api/requirements/:id/version", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const { versionId } = (request.body || {}) as { versionId?: string };
    if (typeof versionId !== "string" || !versionId)
      return reply.code(400).send({ error: "请选择版本" });
    const result = db.transaction(() => {
      const version = db
        .prepare("SELECT id, name, archived_at, published_at FROM versions WHERE id = ?")
        .get(versionId) as JsonObject | undefined;
      if (!version) return { status: 404, error: "版本不存在，请刷新后重新选择" };
      if (version.archived_at || version.published_at)
        return { status: 409, error: "请选择未发布、未归档批次" };
      const conflict = versionOwnershipError(db, [id], versionId);
      if (conflict) return { status: 409, error: conflict };
      const next = db
        .prepare(
          "SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM version_requirements WHERE version_id = ?",
        )
        .get(versionId) as { value: number };
      db.prepare(
        "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?) ON CONFLICT(version_id, requirement_id) DO NOTHING",
      ).run(versionId, id, next.value);
      db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(now(), versionId);
      return { status: 200, id: version.id, name: version.name };
    })();
    return reply.code(result.status).send(result);
  });
}
