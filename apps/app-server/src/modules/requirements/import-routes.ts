import { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { now } from "../../shared/time.ts";
import { versionOwnershipError } from "../releases/queries.ts";
export function registerRequirementImportRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.post("/api/requirements/import", async (request, reply) => {
    const { db } = contexts.forWrite();
    const body = request.body as {
      rows?: Array<{ key?: string; title?: string }>;
      updateExisting?: boolean;
      versionId?: string;
    };
    if (!Array.isArray(body?.rows) || !body.rows.length || body.rows.length > 1000)
      return reply.code(400).send({ error: "请提交 1 至 1000 条需求" });
    const rows: Array<{ key: string; title: string }> = [];
    const seen = new Set<string>();
    for (const [index, row] of body.rows.entries()) {
      const match = typeof row?.key === "string" ? row.key.trim().match(/^\\?#?(\d+)$/) : null;
      const draft =
        typeof row?.key === "string" && /^DRAFT-[a-zA-Z0-9-]{1,80}$/.test(row.key.trim());
      if ((!match && !draft) || typeof row.title !== "string" || !row.title.trim())
        return reply.code(400).send({ error: "第 " + (index + 1) + " 条编号或标题无效" });
      const key = draft ? row.key!.trim() : "#" + match![1];
      if (seen.has(key))
        return reply.code(400).send({ error: "导入内容中编号重复：" + key + "，请移除重复行" });
      seen.add(key);
      rows.push({ key, title: row.title.trim() });
    }
    if (body.versionId && !db.prepare("SELECT id FROM versions WHERE id = ?").get(body.versionId))
      return reply.code(404).send({ error: "目标版本不存在" });
    if (body.versionId) {
      const existingIds = rows.flatMap((row) => {
        const existing = db.prepare("SELECT id FROM requirements WHERE key = ?").get(row.key) as
          { id: string } | undefined;
        return existing ? [existing.id] : [];
      });
      const conflict = versionOwnershipError(db, existingIds, body.versionId);
      if (conflict) return reply.code(409).send({ error: conflict });
    }
    const result = db.transaction(() => {
      let created = 0,
        updated = 0,
        skipped = 0;
      const timestamp = now();
      let sort = body.versionId
        ? (
            db
              .prepare(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM version_requirements WHERE version_id = ?",
              )
              .get(body.versionId) as { next: number }
          ).next
        : 0;
      for (const row of rows) {
        const existing = db.prepare("SELECT id FROM requirements WHERE key = ?").get(row.key) as
          { id: string } | undefined;
        const id = existing?.id || randomUUID();
        if (!existing) {
          db.prepare(
            "INSERT INTO requirements(id, key, title, content_md, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)",
          ).run(id, row.key, row.title, timestamp, timestamp);
          created++;
        } else if (body.updateExisting === true) {
          db.prepare("UPDATE requirements SET title = ?, updated_at = ? WHERE id = ?").run(
            row.title,
            timestamp,
            id,
          );
          updated++;
        } else skipped++;
        if (body.versionId)
          db.prepare(
            "INSERT INTO version_requirements(version_id, requirement_id, sort_order) VALUES (?, ?, ?) ON CONFLICT(version_id, requirement_id) DO NOTHING",
          ).run(body.versionId, id, sort++);
      }
      if (body.versionId)
        db.prepare("UPDATE versions SET updated_at = ? WHERE id = ?").run(
          timestamp,
          body.versionId,
        );
      return { created, updated, skipped };
    })();
    return result;
  });
}
