import type { FastifyInstance } from "fastify";
import {
  clearAgentXRayRuns,
  isAgentXRayRunActive,
  listAgentXRayRuns,
  MAX_XRAY_RUNS,
  readAgentXRayEvent,
  readAgentXRayRawFile,
  readAgentXRayRun,
  subscribeAgentXRayRun,
} from "./runtime/index.ts";
import { stateDirectory } from "./state.ts";

function sendSse(raw: NodeJS.WritableStream, event: string, data: unknown) {
  raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function registerAgentRunRoutes(app: FastifyInstance, home = stateDirectory()) {
  app.get("/local/agent/runs", async (request) => {
    const query = (request.query ?? {}) as { sessionId?: string; includeLegacy?: string };
    const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
    const includeLegacy = query.includeLegacy !== "0" && query.includeLegacy !== "false";
    const items = listAgentXRayRuns(home, {
      ...(sessionId ? { sessionId } : {}),
      includeLegacy,
    });
    return { items, maxRuns: MAX_XRAY_RUNS };
  });

  app.get("/local/agent/runs/:runId", async (request, reply) => {
    const runId = decodeURIComponent((request.params as { runId: string }).runId);
    const query = (request.query ?? {}) as { full?: string };
    const full = query.full === "1" || query.full === "true";
    const detail = readAgentXRayRun(home, runId, { full });
    if (!detail) {
      return reply.code(404).send({
        code: "XRAY_RUN_NOT_FOUND",
        message: "未找到该 Agent 透视运行档案",
      });
    }
    return detail;
  });

  app.get("/local/agent/runs/:runId/events/:seq", async (request, reply) => {
    const params = request.params as { runId: string; seq: string };
    const runId = decodeURIComponent(params.runId);
    const seq = Number(params.seq);
    if (!Number.isInteger(seq) || seq < 1) {
      return reply.code(400).send({ code: "INVALID_SEQ", message: "无效的事件序号" });
    }
    const event = readAgentXRayEvent(home, runId, seq);
    if (!event) {
      return reply.code(404).send({ code: "XRAY_EVENT_NOT_FOUND", message: "未找到该事件记录" });
    }
    return event;
  });

  app.get("/local/agent/runs/:runId/raw", async (request, reply) => {
    const runId = decodeURIComponent((request.params as { runId: string }).runId);
    const query = (request.query ?? {}) as { download?: string };
    const rawFile = readAgentXRayRawFile(home, runId);
    if (!rawFile) {
      return reply.code(404).send({
        code: "XRAY_RUN_NOT_FOUND",
        message: "未找到该 Agent 透视原始日志文件",
      });
    }
    reply.header("Content-Type", "application/x-ndjson; charset=utf-8");
    if (query.download !== "0") {
      reply.header("Content-Disposition", `attachment; filename="${rawFile.fileName}"`);
    }
    return reply.send(rawFile.content);
  });

  app.get("/local/agent/runs/:runId/stream", async (request, reply) => {
    const runId = decodeURIComponent((request.params as { runId: string }).runId);
    const detail = readAgentXRayRun(home, runId, { full: true });
    if (!detail) {
      return reply.code(404).send({
        code: "XRAY_RUN_NOT_FOUND",
        message: "未找到该 Agent 透视运行档案",
      });
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let lastSeq = 0;
    sendSse(raw, "xray_meta", { run: detail.run });
    for (const event of detail.events) {
      if (raw.writableEnded) return;
      lastSeq = Math.max(lastSeq, event.seq);
      sendSse(raw, "xray_event", { event });
    }

    if (!isAgentXRayRunActive(runId) || detail.run.status !== "running") {
      if (!raw.writableEnded) {
        sendSse(raw, "xray_done", { run: detail.run });
        raw.end();
      }
      return;
    }

    const unsubscribe = subscribeAgentXRayRun(runId, (msg) => {
      if (raw.writableEnded) {
        unsubscribe();
        return;
      }
      if (msg.type === "event") {
        if (msg.event.seq <= lastSeq) return;
        lastSeq = msg.event.seq;
        sendSse(raw, "xray_event", { event: msg.event });
      } else {
        sendSse(raw, "xray_done", { run: msg.run });
        unsubscribe();
        raw.end();
      }
    });

    request.raw.on("close", () => {
      unsubscribe();
    });
  });

  app.delete("/local/agent/runs", async () => {
    const result = clearAgentXRayRuns(home);
    return { ok: true, ...result };
  });
}
