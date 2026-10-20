import { type FastifyInstance } from "fastify";
import { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { parseJson, type JsonObject } from "../../shared/json.ts";
export function registerReportRoutes(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/versions/:id/report", async (request, reply) => {
    const { db } = contexts.current();
    const { id } = request.params as { id: string };
    const run = db
      .prepare("SELECT * FROM audit_runs WHERE version_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(id) as JsonObject | undefined;
    if (!run) return reply.code(404).send({ error: "该版本尚无审查报告" });
    const findings = db
      .prepare(
        "SELECT kind, severity, message, evidence_json AS evidence FROM audit_findings WHERE run_id = ?",
      )
      .all(run.id) as JsonObject[];
    return {
      id: run.id,
      versionId: id,
      result: run.result,
      reportMd: run.report_md,
      snapshot: parseJson(run.snapshot_json, {}),
      findings: findings.map((finding) => ({
        ...finding,
        evidence: parseJson(finding.evidence, {}),
      })),
      createdAt: run.created_at,
    };
  });
}
