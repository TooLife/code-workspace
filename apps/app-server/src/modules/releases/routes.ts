import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { now } from "../../shared/time.ts";
import { applyPlan, registerReleasePlanning } from "./planning.ts";
import { registerPushPlans } from "./push-plan.ts";
import { versionDetail, versionOwnershipError } from "./queries.ts";
import { registerRequirementScheduling } from "./requirement-schedule.ts";
import { registerVersionSplitting } from "./version-split.ts";
export function registerVersionRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  registerReleasePlanning(app, contexts);

  registerVersionSplitting(app, contexts);

  registerRequirementScheduling(app, contexts);

  registerPushPlans(app, contexts);

  app.get("/api/versions", async () => {
    const { db } = contexts.current();
    return db
      .prepare(
        `
      SELECT v.id, v.name, v.notes_md AS notesMd, v.release_date AS releaseDate, v.updated_at AS updatedAt, v.published_at AS publishedAt, v.schedule_order AS scheduleOrder,
        (SELECT COUNT(*) FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
          WHERE vr.version_id = v.id AND r.cancelled_at IS NULL) AS requirementCount,
        (SELECT result FROM audit_runs ar WHERE ar.version_id = v.id ORDER BY created_at DESC LIMIT 1) AS auditResult
      FROM versions v WHERE v.archived_at IS NULL ORDER BY v.release_date IS NULL,v.release_date,v.schedule_order,v.created_at,v.id
    `,
      )
      .all();
  });

  app.get("/api/versions/:id", async (request, reply) => {
    const { db } = contexts.current();
    const detail = versionDetail(db, (request.params as { id: string }).id);
    return detail ?? reply.code(404).send({ error: "版本不存在" });
  });

  app.post("/api/versions", async (request, reply) => {
    try {
      const { db } = contexts.forWrite();
      const result = applyPlan(db, { ...(request.body as any), operation: "create" });
      return reply.code(201).send(versionDetail(db, result.id!));
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "保存失败" });
    }
  });

  app.patch("/api/versions/:id", async (request, reply) => {
    try {
      const { db } = contexts.forWrite();
      const id = (request.params as { id: string }).id;
      applyPlan(db, { ...(request.body as any), operation: "edit", id });
      return versionDetail(db, id);
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : "保存失败" });
    }
  });

  app.put("/api/versions/:id/requirements", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    if (!versionDetail(db, id)) return reply.code(404).send({ error: "版本不存在" });
    if (db.prepare("SELECT id FROM versions WHERE id=? AND published_at IS NOT NULL").get(id))
      return reply.code(409).send({ error: "已发布批次不能调整需求" });
    const body = request.body as { requirementIds?: string[] };
    const conflict = versionOwnershipError(db, body.requirementIds ?? [], id);
    if (conflict) return reply.code(409).send({ error: conflict });
    db.transaction(() => {
      db.prepare("DELETE FROM version_requirements WHERE version_id = ?").run(id);
      (body.requirementIds ?? []).forEach((requirementId, index) =>
        db
          .prepare(
            "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?)",
          )
          .run(id, requirementId, index),
      );
      db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(now(), id);
    })();
    return versionDetail(db, id);
  });
}
