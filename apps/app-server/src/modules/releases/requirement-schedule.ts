import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";

export function registerRequirementScheduling(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.post("/api/requirements/:id/schedule", async (request, reply) => {
    const { db } = contexts.forWrite();
    const { id } = request.params as { id: string };
    const body = (request.body || {}) as {
      versionId?: string;
      expectedVersionId?: string | null;
      create?: { name?: string; releaseDate?: string | null; notesMd?: string };
    };
    try {
      const result = db.transaction(() => {
        if (!db.prepare("SELECT id FROM requirements WHERE id = ?").get(id))
          throw new Error("需求不存在");
        const current = db
          .prepare(
            "SELECT v.id, v.archived_at, v.published_at FROM versions v JOIN version_requirements vr ON vr.version_id = v.id WHERE vr.requirement_id = ?",
          )
          .get(id) as
          { id: string; archived_at: string | null; published_at: string | null } | undefined;
        if (current?.published_at) throw new Error("已发布批次不能调整需求");
        if (current?.archived_at) throw new Error("需求所属版本已归档，请先恢复版本");
        if (body.expectedVersionId !== (current?.id || null))
          throw new Error("需求所属版本已变化，请刷新后重新安排");
        if (Boolean(body.versionId) === Boolean(body.create))
          throw new Error("请选择已有版本或创建新版本");
        const timestamp = new Date().toISOString();
        let target: { id: string; name: string; archived_at?: string | null };
        if (body.create) throw new Error("请先在发布计划中新建批次，确认编号后再安排需求");
        const version = db
          .prepare("SELECT id,name,archived_at,published_at FROM versions WHERE id=?")
          .get(body.versionId) as
          | { id: string; name: string; archived_at: string | null; published_at: string | null }
          | undefined;
        if (!version || version.archived_at || version.published_at)
          throw new Error("请选择未发布、未归档的目标批次");
        target = version;
        if (target.id === current?.id) return { id: target.id, name: target.name };
        const affected = [current?.id, target.id].filter(Boolean);
        const jobs = db
          .prepare("SELECT input_json FROM jobs WHERE state IN ('pending', 'running')")
          .all() as Array<{ input_json: string }>;
        if (jobs.some((job) => affected.includes(JSON.parse(job.input_json).versionId)))
          throw new Error("受影响版本有运行中的任务，请等待完成");
        db.prepare("DELETE FROM version_requirements WHERE requirement_id = ?").run(id);
        const next = db
          .prepare(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM version_requirements WHERE version_id = ?",
          )
          .get(target.id) as { value: number };
        db.prepare(
          "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?)",
        ).run(target.id, id, next.value);
        for (const versionId of affected) {
          db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(timestamp, versionId);
          if (db.prepare("SELECT id FROM audit_runs WHERE version_id = ? LIMIT 1").get(versionId))
            db.prepare(
              "INSERT INTO audit_runs(id, version_id, result, report_md, snapshot_json, created_at) VALUES (?, ?, 'STALE', ?, ?, ?)",
            ).run(
              randomUUID(),
              versionId,
              "需求所属版本已调整，请重新执行审查。",
              JSON.stringify({ requirementId: id, from: current?.id || null, to: target.id }),
              timestamp,
            );
        }
        return { id: target.id, name: target.name };
      })();
      return result;
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : "安排失败，未保存变更" });
    }
  });
}
