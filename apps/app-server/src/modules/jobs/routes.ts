import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";

export function registerJobRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/jobs/:id", async (request, reply) => {
    const { queue } = contexts.current();
    const job = queue.get((request.params as { id: string }).id);
    return job ?? reply.code(404).send({ error: "任务不存在" });
  });

  app.get("/api/jobs/:id/events", async (request, reply) => {
    const { queue } = contexts.current();
    const { id } = request.params as { id: string };
    if (!queue.get(id)) return reply.code(404).send({ error: "任务不存在" });
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    const write = (event: { type: string; data: unknown }) =>
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
    const isTerminalState = (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      ["succeeded", "failed", "cancelled"].includes(String((value as { state?: unknown }).state));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      queue.events.off(id, listener);
      request.raw.off("close", cleanup);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    };
    const listener = (event: { type: string; data: unknown }) => {
      if (cleaned) return;
      write(event);
      if (event.type === "state" && isTerminalState(event.data)) cleanup();
    };
    queue.events.on(id, listener);
    request.raw.once("close", cleanup);
    const snapshot = queue.get(id);
    if (!snapshot || cleaned) return;
    write({ type: "snapshot", data: snapshot });
    if (isTerminalState(snapshot)) cleanup();
  });

  app.post("/api/jobs/:id/cancel", async (request, reply) => {
    const { queue } = contexts.forWrite();
    const cancelled = queue.cancel((request.params as { id: string }).id);
    return cancelled
      ? { cancelled: true }
      : reply.code(409).send({ error: "任务已进入不可取消阶段" });
  });
}
