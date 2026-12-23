import type { FastifyInstance } from "fastify";
import {
  UpdateConflictError,
  type UpdateManager,
  type UpdaterPreferences,
} from "./runtime/index.ts";

export function registerUpdateRoutes(app: FastifyInstance, updateManager: UpdateManager) {
  app.get("/local/update/status", async () => {
    return await updateManager.getStatus();
  });

  app.post("/local/update/check", async () => {
    return await updateManager.checkNow();
  });

  app.post("/local/update/plan", async (request) => {
    const body = (request.body ?? {}) as { targetTag?: string } | null;
    const targetTag = typeof body?.targetTag === "string" ? body.targetTag.trim() : undefined;
    return await updateManager.inspectUpgradePlan(targetTag || undefined);
  });

  app.patch("/local/update/settings", async (request) => {
    const body = (request.body ?? {}) as Partial<UpdaterPreferences> | null;
    const settings = updateManager.updateSettings({
      ...(typeof body?.autoCheck === "boolean" ? { autoCheck: body.autoCheck } : {}),
      ...(typeof body?.checkIntervalMinutes === "number"
        ? { checkIntervalMinutes: body.checkIntervalMinutes }
        : {}),
      ...(typeof body?.ignoredVersion === "string" ? { ignoredVersion: body.ignoredVersion } : {}),
    });
    const status = await updateManager.getStatus();
    return { ...status, settings };
  });

  app.post("/local/update/install", async (request, reply) => {
    const body = (request.body ?? {}) as {
      targetTag?: string;
      syncBackend?: boolean;
      forceCancelActiveTasks?: boolean;
      actionCardId?: string;
    } | null;
    try {
      const job = await updateManager.startInstall({
        ...(typeof body?.targetTag === "string" && body.targetTag.trim()
          ? { targetTag: body.targetTag.trim() }
          : {}),
        ...(typeof body?.syncBackend === "boolean" ? { syncBackend: body.syncBackend } : {}),
        ...(typeof body?.forceCancelActiveTasks === "boolean"
          ? { forceCancelActiveTasks: body.forceCancelActiveTasks }
          : {}),
        ...(typeof body?.actionCardId === "string" && body.actionCardId.trim()
          ? { actionCardId: body.actionCardId.trim() }
          : {}),
      });
      return { jobId: job.jobId, job };
    } catch (error) {
      if (error instanceof UpdateConflictError) {
        return reply.code(409).send({
          code: error.code,
          message: error.message,
          ...(error.activeTasks ? { activeTasks: error.activeTasks } : {}),
        });
      }
      throw error;
    }
  });

  app.get("/local/update/job", async () => {
    return { job: updateManager.getJob() };
  });
}
