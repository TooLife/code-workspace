import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

export function releaseSnapshot(db: WorkbenchDatabase, id: string) {
  const version = db
    .prepare("SELECT id,name,release_date,archived_at FROM versions WHERE id=?")
    .get(id) as
    | { id: string; name: string; release_date: string | null; archived_at: string | null }
    | undefined;
  // A cancelled requirement is archived: it is not part of the version any more, so its
  // branches must not be reviewed or reported as part of the release.
  const requirements = db
    .prepare(
      "SELECT r.id,r.key,r.title FROM requirements r JOIN version_requirements vr ON vr.requirement_id=r.id WHERE vr.version_id=? AND r.cancelled_at IS NULL ORDER BY r.id",
    )
    .all(id);
  const mounts = db
    .prepare(
      "SELECT er.requirement_id, er.repository_id, er.branch, r.alias, r.canonical_path, r.remote_url, r.review_enabled, r.commit_compare_branch AS compare_branch FROM effective_requirement_repositories er JOIN repositories r ON r.id=er.repository_id JOIN version_requirements vr ON vr.requirement_id=er.requirement_id JOIN requirements req ON req.id=er.requirement_id AND req.cancelled_at IS NULL WHERE vr.version_id=? ORDER BY er.repository_id,er.requirement_id,er.branch",
    )
    .all(id) as Array<{
    requirement_id: string;
    repository_id: string;
    branch: string;
    alias: string;
    canonical_path: string;
    remote_url: string | null;
    review_enabled: number;
    compare_branch: string;
  }>;
  return { version, requirements, mounts };
}
export const snapshotHash = (snapshot: any) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        snapshot?.version && snapshot?.mounts
          ? {
              ...snapshot,
              mounts: snapshot.mounts.map((mount: any) => ({ ...mount, canonical_path: "" })),
              version: { id: snapshot.version.id, archived_at: snapshot.version.archived_at },
            }
          : snapshot,
      ),
    )
    .digest("hex");
export function registerReleaseIntegrity(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/versions/:id/audit-progress", async (request) => {
    const { db, queue } = contexts.current();
    const { id } = request.params as { id: string };
    const latest = db
      .prepare(
        "SELECT id FROM jobs WHERE kind='version.audit' AND json_extract(input_json,'$.versionId')=? AND json_extract(input_json,'$.runId') IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(id) as { id: string } | undefined;
    if (!latest) return null;
    const job = queue.get(latest.id)!;
    const input = job.input as { runId: string };
    const logs = job.logs as string[];
    const run = db
      .prepare("SELECT result,snapshot_json FROM audit_runs WHERE id=?")
      .get(input.runId) as { result: string; snapshot_json: string } | undefined;
    const snapshot = run ? JSON.parse(run.snapshot_json) : null;
    const hasDeliveries = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='notification_deliveries'",
      )
      .get();
    const delivery = hasDeliveries
      ? db
          .prepare(
            "SELECT state,message FROM notification_deliveries WHERE report_id=? ORDER BY created_at DESC LIMIT 1",
          )
          .get(input.runId)
      : null;
    return {
      jobId: latest.id,
      runId: input.runId,
      state: job.state,
      error: job.error,
      logs,
      result: run?.result || null,
      // The total shrinks as unchanged repositories drop out, so read the last figure logged.
      total:
        Number(
          [...logs]
            .reverse()
            .find((line) => line.startsWith("审查仓库总数："))
            ?.split("：")[1] || 0,
        ) ||
        snapshot?.results.length ||
        0,
      fetched: logs.filter((line) => line.startsWith("仓库快照已获取：")).length,
      reviewing: logs.some((line) => line.startsWith("开始完整性检查：")),
      delivery,
      workspaceFile: snapshot?.workspaceFile || null,
    };
  });
  app.get("/api/versions/:id/integrity-reports", async (request) => {
    const { db } = contexts.current(),
      { id } = request.params as { id: string };
    return (
      db
        .prepare(
          "SELECT id,result,report_md,created_at,snapshot_json FROM audit_runs WHERE version_id=? AND json_extract(snapshot_json,'$.type')='release-integrity' ORDER BY created_at DESC",
        )
        .all(id) as any[]
    ).map((run) => {
      const snapshot = JSON.parse(run.snapshot_json);
      return {
        id: run.id,
        result: run.result,
        reportMd: run.report_md,
        createdAt: run.created_at,
        workspaceFile: snapshot.workspaceFile,
        analysis: {
          results: snapshot.results,
          excludedRepositories: snapshot.excludedRepositories || [],
          requirements: snapshot.input?.requirements || [],
          uncoveredRequirements: snapshot.uncoveredRequirements || [],
          formatVersion: snapshot.formatVersion || 1,
        },
        stale: snapshotHash(snapshot.input) !== snapshotHash(releaseSnapshot(db, id)),
      };
    });
  });
}
