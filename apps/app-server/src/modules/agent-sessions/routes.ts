import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { requestUserId } from "../accounts/access-policy.ts";
import { viewerParent } from "../accounts/service.ts";
import { workspaceAgentSessions } from "./queries.ts";
import { agentSessionTarget, openAgentSession } from "./service.ts";
export function registerAgentSessionRoutes(
  app: FastifyInstance,
  contexts: WorkbenchContextManager,
) {
  app.get("/api/workspaces/:id/agent-sessions", async (request, reply) => {
    const context = contexts.current();
    const { db } = context;
    const { id } = request.params as { id: string };
    const listed = workspaceAgentSessions(
      db,
      id,
      viewerParent(db, requestUserId(request as { userId?: string }), context.parent),
    );
    if ("error" in listed) return reply.code(listed.error.status).send(listed.error.body);
    return listed;
  });

  app.post("/api/workspaces/:id/agent-sessions/open", async (request, reply) => {
    const context = contexts.current();
    const { db } = context;
    const { id } = request.params as { id: string };
    const body = request.body as { tool?: string; id?: string };
    const listed = workspaceAgentSessions(
      db,
      id,
      viewerParent(db, requestUserId(request as { userId?: string }), context.parent),
    );
    if ("error" in listed) return reply.code(listed.error.status).send(listed.error.body);
    if (!listed.linked)
      return reply.code(409).send({ error: "虚拟 Workspace 没有本地目录，不能打开 Agent 会话" });
    const session = listed.sessions.find((item) => item.tool === body.tool && item.id === body.id);
    if (!session) return reply.code(404).send({ error: "会话不存在或不属于这个 Workspace" });
    const target = agentSessionTarget(session);
    if (!target) return reply.code(400).send({ error: "这个会话不能在应用里打开" });
    try {
      await openAgentSession(target);
      return reply.code(202).send({ opened: true, tool: session.tool });
    } catch (error) {
      return reply
        .code(503)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
