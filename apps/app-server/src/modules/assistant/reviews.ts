import { sharedReviewRecord } from "@code-workspace/core";
import type { FastifyInstance } from "fastify";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import { releaseSnapshot, snapshotHash } from "../reviews/integrity.ts";
import { readableReport } from "../reviews/report-format.ts";

export function registerAssistantReviews(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/versions/:id/audit-input", async (request, reply) => {
    const snapshot = releaseSnapshot(contexts.current().db, (request.params as { id: string }).id);
    if (!snapshot.version || snapshot.version.archived_at)
      return reply.code(409).send({ error: "请选择未归档版本" });
    const sanitized = {
      ...snapshot,
      mounts: snapshot.mounts.map((mount) => ({ ...mount, canonical_path: "" })),
    };
    return { snapshot: sanitized, inputHash: snapshotHash(sanitized) };
  });
  app.post("/api/versions/:id/local-reports", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as {
      runId: string;
      result: string;
      snapshot: any;
      createdAt: string;
    };
    if (
      !body ||
      !/^[\w-]{1,100}$/.test(body.runId) ||
      !Array.isArray(body.snapshot?.input?.mounts) ||
      !Array.isArray(body.snapshot?.results) ||
      !Array.isArray(body.snapshot?.uncoveredRequirements) ||
      !Number.isFinite(Date.parse(body.createdAt)) ||
      body.snapshot.inputHash !== snapshotHash(body.snapshot.input) ||
      body.snapshot?.version?.id !== id ||
      !["PASS", "WARN", "BLOCKED", "STALE"].includes(body.result)
    )
      return reply.code(400).send({ error: "审查报告格式无效" });
    const db = contexts.forWrite().db;
    const current = releaseSnapshot(db, id);
    if (!current.version) return reply.code(404).send({ error: "版本不存在" });
    const sanitizedCurrent = {
      ...current,
      mounts: current.mounts.map((mount) => ({ ...mount, canonical_path: "" })),
    };
    const previous = db
      .prepare("SELECT version_id,result FROM audit_runs WHERE id=?")
      .get(body.runId) as { version_id: string; result: string } | undefined;
    if (previous) {
      if (previous.version_id !== id)
        return reply.code(409).send({ error: "审查报告 ID 已被其他版本使用" });
      return { saved: true, runId: body.runId, result: previous.result };
    }
    const snapshot = sharedReviewRecord(body).snapshot;
    delete snapshot.workspaceFile;
    snapshot.input.mounts = snapshot.input.mounts.map((mount: any) => ({
      ...mount,
      canonical_path: "",
    }));
    snapshot.stale = snapshotHash(sanitizedCurrent) !== snapshot.inputHash;
    const result = snapshot.stale ? "STALE" : body.result;
    let report: string;
    try {
      report = readableReport(snapshot, result, body.createdAt, body.runId);
    } catch {
      return reply.code(400).send({ error: "审查结果内容无效" });
    }
    db.prepare(
      "INSERT INTO audit_runs(id,version_id,result,report_md,snapshot_json,created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    ).run(body.runId, id, result, report, JSON.stringify(snapshot), body.createdAt);
    return { saved: true, runId: body.runId, result };
  });
}
