import type { FastifyInstance } from "fastify";
import { stateDirectory } from "../state.ts";
import { listSkillSummaries } from "./registry.ts";
import { getSkillDocument, getSkillJob, userSkillsDirectory } from "./runner.ts";

export function registerSkillRoutes(app: FastifyInstance, home = stateDirectory()) {
  app.get("/local/skills", async () => {
    const items = listSkillSummaries(userSkillsDirectory(home));
    return { items };
  });

  app.get("/local/skills/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const doc = getSkillDocument(id, home);
    if (!doc) {
      return reply.code(404).send({ code: "SKILL_NOT_FOUND", message: `未找到 Skill：${id}` });
    }
    return {
      ...doc.manifest,
      source: doc.source,
      promptTokens: doc.promptTokens,
      prompt: doc.prompt,
    };
  });

  app.get("/local/skill-runs/:jobId", async (request, reply) => {
    const jobId = (request.params as { jobId: string }).jobId;
    const job = getSkillJob(jobId);
    if (!job) {
      return reply.code(404).send({ code: "SKILL_JOB_NOT_FOUND", message: "未找到该 Skill 任务" });
    }
    return job;
  });
}
