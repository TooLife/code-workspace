import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { assistantStorage } from "./storage.ts";
import { definition, registerDefinition } from "./workspaces.ts";

/** Shared endpoints never interpret a browser-supplied path on the server. */
export function registerCentralBoundary(app: FastifyInstance, contexts: WorkbenchContextManager) {
  assistantStorage(contexts.current().db);
  app.get("/api/workspaces/:id/definition", async (request) =>
    definition(contexts.current().db, (request.params as { id: string }).id),
  );
  const handle = async (request: FastifyRequest, reply: FastifyReply) => {
    const url = request.url.split("?")[0],
      method = request.method;
    const createRequirement = url.match(/^\/api\/requirements\/([^/]+)\/workspace$/);
    const editWorkspace = url.match(/^\/api\/workspaces\/([^/]+)\/repositories$/);
    if (method === "PUT" && editWorkspace) {
      try {
        const context = contexts.forWrite();
        const id = decodeURIComponent(editWorkspace[1]);
        const result = registerDefinition(
          context.db,
          (request as { userId?: string }).userId || "",
          String(request.headers["idempotency-key"] || randomUUID()),
          request.body as Parameters<typeof registerDefinition>[3],
          id,
        );
        const jobId = context.queue.create(
          "workspace.definition.update",
          { workspaceId: id },
          async () => ({ workspaceId: id }),
        );
        return reply.send({ workspaceId: id, definition: result, jobId });
      } catch (error) {
        return reply.code(400).send({ error: (error as Error).message });
      }
    }
    if (method === "DELETE" && /^\/api\/workspaces\/[^/]+$/.test(url)) {
      const db = contexts.forWrite().db;
      const id = decodeURIComponent(url.split("/").at(-1)!);
      const row = db.prepare("SELECT slug FROM workspaces WHERE id=?").get(id) as
        { slug: string } | undefined;
      if (!row) return reply.code(404).send({ error: "Workspace 不存在" });
      if ((request.body as { confirmation?: string })?.confirmation !== row.slug)
        return reply.code(400).send({ error: "请输入完整 Workspace 名称" });
      if (
        db.prepare("SELECT 1 FROM workspace_mounts WHERE workspace_id=? AND state='ready'").get(id)
      )
        return reply
          .code(409)
          .send({ error: "其他设备仍有本地副本，请先在对应设备移除；共享定义已保留" });
      if (
        db
          .prepare(
            "SELECT 1 FROM local_operations WHERE workspace_id=? AND state IN ('queued','running','interrupted')",
          )
          .get(id)
      )
        return reply
          .code(409)
          .send({ error: "仍有未结束的本机任务，请先完成或取消任务；共享定义已保留" });
      db.prepare("DELETE FROM workspaces WHERE id=?").run(id);
      return reply.send({ deleted: true });
    }
    if (method === "POST" && (url === "/api/workspaces" || createRequirement)) {
      const body = request.body as Parameters<typeof registerDefinition>[3] & {
        materialize?: boolean;
        sourceWorkspaceId?: string;
      };
      const userId = (request as { userId?: string }).userId || "";
      if (!userId) return reply.code(401).send({ error: "请先登录" });
      try {
        if (body.materialize && body.sourceWorkspaceId) {
          const db = contexts.current().db;
          if (
            createRequirement &&
            !db
              .prepare("SELECT id FROM workspaces WHERE id=? AND requirement_id=?")
              .get(body.sourceWorkspaceId, decodeURIComponent(createRequirement[1]))
          )
            return reply.code(409).send({ error: "Workspace 不属于当前需求" });
          if (
            db.prepare("SELECT id FROM archived_workspaces WHERE id=?").get(body.sourceWorkspaceId)
          )
            return reply.code(409).send({ error: "Workspace 已归档，请先恢复" });
          return reply.send({
            workspaceId: definition(contexts.current().db, body.sourceWorkspaceId).id,
          });
        }
        const result = registerDefinition(
          contexts.forWrite().db,
          userId,
          String(request.headers["idempotency-key"] || ""),
          {
            ...body,
            ...(createRequirement
              ? { requirementId: decodeURIComponent(createRequirement[1]) }
              : {}),
          },
        );
        return reply
          .code(201)
          .send({ workspaceId: result.id, definition: result, localState: "not_created" });
      } catch (error) {
        return reply.code(400).send({ error: (error as Error).message });
      }
    }
  };
  app.post("/api/workspaces", handle);
  app.post("/api/requirements/:id/workspace", handle);
  app.put("/api/workspaces/:id/repositories", handle);
  app.delete("/api/workspaces/:id", handle);
  const required = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(409)
      .send({ error: "请通过当前电脑的 Workspace 助手执行", code: "ASSISTANT_REQUIRED" });
  app.patch("/api/settings", required);
  app.post("/api/dialogs/select-directory", required);
  app.post("/api/settings/tools/detect", required);
  app.post("/api/launches", required);
  app.get("/api/workspaces/:id/agent-sessions", required);
  app.post("/api/workspaces/:id/agent-sessions/open", required);
  app.get("/api/workspaces/:id/repositories/:index/commits", required);
  app.post("/api/workspaces/:id/repositories/:index/merge", required);
  app.post("/api/versions/:id/audits", required);
}
