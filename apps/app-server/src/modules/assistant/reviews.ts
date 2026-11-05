import { sharedReviewRecord } from "@code-workspace/core";
import type { FastifyInstance } from "fastify";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import {
  findingResult,
  stricterResult,
} from "../../../../../packages/runtime/src/ai/branch-review.ts";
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
  app.post("/api/versions/:id/integrity-reports/:runId/semantic-review", async (request, reply) => {
    const { id, runId } = request.params as { id: string; runId: string };
    const body = request.body as {
      findings?: unknown;
      summary?: unknown;
      coverage?: unknown;
      scriptChanges?: unknown;
      model?: unknown;
      finishedAt?: unknown;
      rounds?: unknown;
      status?: unknown;
      error?: unknown;
      trace?: { steps?: unknown; tools?: unknown; durationMs?: unknown; model?: unknown };
    };
    const findings = semanticFindings(body?.findings);
    const compared = semanticCoverage(body?.coverage);
    const scriptChanges = acceptPostedScriptChanges(body?.scriptChanges);
    const status = body?.status;
    if (!findings || (status !== "complete" && status !== "incomplete" && status !== "failed"))
      return reply.code(400).send({ error: "语义审查结果无效" });
    const db = contexts.forWrite().db;
    const run = db
      .prepare("SELECT version_id, result, snapshot_json FROM audit_runs WHERE id=?")
      .get(runId) as { version_id: string; result: string; snapshot_json: string } | undefined;
    if (!run || run.version_id !== id) return reply.code(404).send({ error: "报告不存在" });
    const snapshot = JSON.parse(run.snapshot_json);
    if ((snapshot.formatVersion || 1) < 5)
      return reply.code(409).send({ error: "旧审查口径，请重新审查" });
    const coverage = snapshot.coverageResult || run.result;
    snapshot.coverageResult = coverage;
    const merged =
      status === "failed" ? coverage : stricterResult(coverage, findingResult(findings));
    snapshot.mergedResult = merged;
    snapshot.semanticReview = {
      findings,
      coverage: compared,
      summary: String(body.summary || "").slice(0, 8000),
      model: String(body.model || "").slice(0, 200),
      finishedAt: String(body.finishedAt || ""),
      rounds: Number(body.rounds) || 0,
      status,
      ...(body.error ? { error: String(body.error).slice(0, 500) } : {}),
      trace: {
        steps: Number(body.trace?.steps) || 0,
        tools: Array.isArray(body.trace?.tools) ? body.trace.tools.map(String).slice(0, 40) : [],
        durationMs: Number(body.trace?.durationMs) || 0,
        model: String(body.trace?.model || body.model || "").slice(0, 200),
      },
    };
    // 有脚本变更只作标记，不改变审查 PASS / WARN。
    snapshot.scriptChanges = scriptChanges;
    db.prepare("UPDATE audit_runs SET result=?, snapshot_json=? WHERE id=?").run(
      merged,
      JSON.stringify(snapshot),
      runId,
    );
    return { saved: true, runId, result: merged };
  });
}

const FINDING_KIND = new Set(["mismatch", "incomplete", "contamination", "risk"]);
const FINDING_SEVERITY = new Set(["high", "medium", "low"]);

function semanticFindings(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const findings = [];
  for (const item of value) {
    const row = item as {
      repository?: unknown;
      branch?: unknown;
      kind?: unknown;
      severity?: unknown;
      message?: unknown;
      evidence?: { shas?: unknown; files?: unknown };
    };
    const shas = Array.isArray(row.evidence?.shas)
      ? row.evidence.shas.map(String).slice(0, 20)
      : [];
    if (
      typeof row.repository !== "string" ||
      typeof row.branch !== "string" ||
      !FINDING_KIND.has(String(row.kind)) ||
      !FINDING_SEVERITY.has(String(row.severity)) ||
      typeof row.message !== "string" ||
      shas.some((sha) => !/^[0-9a-f]{7,40}$/i.test(sha))
    )
      return undefined;
    findings.push({
      repository: row.repository.slice(0, 200),
      branch: row.branch.slice(0, 200),
      kind: String(row.kind),
      severity: String(row.severity),
      message: row.message.slice(0, 500),
      evidence: {
        shas,
        ...(Array.isArray(row.evidence?.files)
          ? { files: row.evidence.files.map(String).slice(0, 20) }
          : {}),
      },
    });
  }
  return findings;
}

function semanticCoverage(value: unknown) {
  if (!Array.isArray(value)) return [];
  const coverage = [];
  for (const item of value.slice(0, 50)) {
    const row = item as {
      repository?: unknown;
      branches?: unknown;
      extras?: unknown;
    };
    if (typeof row.repository !== "string") continue;
    const branches = Array.isArray(row.branches)
      ? row.branches.slice(0, 100).flatMap((branch) => {
          const item = branch as { name?: unknown; included?: unknown };
          if (typeof item.name !== "string") return [];
          return [{ name: item.name.slice(0, 200), included: item.included === true }];
        })
      : [];
    const extras = Array.isArray(row.extras)
      ? row.extras.slice(0, 200).flatMap((extra) => {
          const item = extra as { sha?: unknown; subject?: unknown };
          const sha = String(item.sha || "").toLowerCase();
          if (!/^[0-9a-f]{7}$/.test(sha)) return [];
          return [
            {
              sha,
              subject: String(item.subject || "")
                .replace(/[\r\n]+/g, " ")
                .trim()
                .slice(0, 200),
            },
          ];
        })
      : [];
    coverage.push({ repository: row.repository.slice(0, 200), branches, extras });
  }
  return coverage;
}

function acceptPostedScriptChanges(value: unknown) {
  if (!value || typeof value !== "object") return { status: "incomplete", items: [] };
  const row = value as { status?: unknown; items?: unknown };
  const status =
    row.status === "none" || row.status === "found" || row.status === "incomplete"
      ? row.status
      : "incomplete";
  const items = [];
  if (Array.isArray(row.items)) {
    for (const item of row.items.slice(0, 100)) {
      const entry = item as {
        repository?: unknown;
        branch?: unknown;
        path?: unknown;
        reason?: unknown;
      };
      const path = String(entry.path || "")
        .replace(/\\/g, "/")
        .trim();
      const branch = typeof entry.branch === "string" ? entry.branch.trim() : "";
      if (
        typeof entry.repository !== "string" ||
        !entry.repository.trim() ||
        !branch ||
        branch.includes("..") ||
        !path ||
        path.startsWith("/") ||
        /^[A-Za-z]:[\\/]/.test(path) ||
        path.split("/").includes("..") ||
        typeof entry.reason !== "string" ||
        !entry.reason.trim()
      )
        continue;
      items.push({
        repository: entry.repository.trim().slice(0, 200),
        branch: branch.slice(0, 200),
        path: path.slice(0, 500),
        reason: entry.reason.trim().slice(0, 300),
      });
    }
  }
  if (status === "found" && !items.length) return { status: "incomplete", items: [] };
  if (status === "none") return { status: "none", items: [] };
  return { status, items };
}
