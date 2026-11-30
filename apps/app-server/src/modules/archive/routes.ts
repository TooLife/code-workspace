import type { FastifyInstance } from "fastify";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

type Row = Record<string, any>;
export function archiveState(
  db: WorkbenchDatabase,
  kind: "versions" | "requirements" | "workspaces",
  id: string,
) {
  const source = kind === "versions" ? "versions" : "archived_" + kind;
  return (
    (db.prepare(`SELECT archived_at FROM ${source} WHERE id = ?`).get(id) as Row | undefined)
      ?.archived_at || null
  );
}
function workspaceBusy(db: WorkbenchDatabase, id: string) {
  const refers = (value: unknown): boolean => {
    if (value === id) return true;
    return Boolean(value && typeof value === "object" && Object.values(value).some(refers));
  };
  return (
    db.prepare("SELECT input_json FROM jobs WHERE state IN ('pending', 'running')").all() as Row[]
  ).some((job) => {
    try {
      return refers(JSON.parse(job.input_json));
    } catch {
      return true;
    }
  });
}
function ownWorkspaceArchive(db: WorkbenchDatabase, id: unknown) {
  if (typeof id !== "string") return false;
  const row = db
    .prepare("SELECT requirement_id, archived_at FROM workspaces WHERE id = ?")
    .get(id) as Row | undefined;
  return Boolean(row && !row.requirement_id && row.archived_at);
}
function impact(db: WorkbenchDatabase, id: string) {
  const version = db
    .prepare("SELECT id, name, archived_at AS archivedAt FROM versions WHERE id = ?")
    .get(id) as Row | undefined;
  if (!version) return null;
  const requirements = db
    .prepare(
      `SELECT r.id, r.key, r.title,
    (SELECT group_concat(w.slug, '、') FROM workspaces w WHERE w.requirement_id = r.id) AS workspaceSlug,
    (SELECT group_concat(w.id) FROM workspaces w WHERE w.requirement_id = r.id) AS workspaceIds,
    NOT EXISTS (SELECT 1 FROM version_requirements other JOIN versions v ON v.id = other.version_id
      WHERE other.requirement_id = r.id AND v.id != ? AND v.archived_at IS NULL) AS affected
    FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
    WHERE vr.version_id = ? AND r.cancelled_at IS NULL ORDER BY vr.sort_order, r.key`,
    )
    .all(id, id) as Row[];
  const ids = new Set([
    id,
    ...requirements.flatMap((r) => [
      r.id,
      ...String(r.workspaceIds || "")
        .split(",")
        .filter(Boolean),
    ]),
  ]);
  // Include audits of shared versions: those jobs also consume the same requirements.
  for (const row of db
    .prepare(
      `SELECT DISTINCT other.version_id AS id FROM version_requirements own
    JOIN version_requirements other ON other.requirement_id = own.requirement_id WHERE own.version_id = ?`,
    )
    .all(id) as Row[])
    ids.add(row.id);
  function refers(value: unknown): boolean {
    if (typeof value === "string") return ids.has(value);
    return Boolean(value && typeof value === "object" && Object.values(value).some(refers));
  }
  const busyJobs = (
    db
      .prepare("SELECT id, kind, input_json FROM jobs WHERE state IN ('pending', 'running')")
      .all() as Row[]
  )
    .filter((job) => {
      try {
        return refers(JSON.parse(job.input_json));
      } catch {
        return true;
      }
    })
    .map(({ id, kind }) => ({ id, kind }));
  return {
    version,
    requirements: requirements.map(({ workspaceIds, ...r }) => ({
      ...r,
      affected: Boolean(r.affected),
    })),
    busyJobs,
    requirementCount: requirements.filter((r) => r.affected).length,
    workspaceCount: requirements
      .filter((r) => r.affected && r.workspaceIds)
      .reduce((sum, r) => sum + String(r.workspaceIds).split(",").filter(Boolean).length, 0),
    retainedCount: requirements.filter((r) => !r.affected).length,
  };
}
export function registerArchives(app: FastifyInstance, contexts: WorkbenchContextManager) {
  // Enforce read-only archives even for stale tabs and direct API callers.
  app.addHook("preHandler", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !request.url.startsWith("/api/"))
      return;
    const pathname = request.url.split("?")[0];
    if (
      /^\/api\/versions\/[^/]+\/(archive|restore)$/.test(pathname) ||
      /^\/api\/workspaces\/[^/]+\/(archive|restore)$/.test(pathname) ||
      /^\/api\/requirements\/[^/]+\/restore$/.test(pathname) ||
      pathname === "/api/launches"
    )
      return;
    const { db } = contexts.current();
    const match = pathname.match(/^\/api\/(versions|requirements|workspaces)\/([^/]+)/);
    const blocked = (kind: "versions" | "requirements" | "workspaces", value: unknown) =>
      typeof value === "string" && Boolean(archiveState(db, kind, value));
    const archivedError = (workspaceId?: unknown) =>
      ownWorkspaceArchive(
        db,
        workspaceId ?? (match?.[1] === "workspaces" ? decodeURIComponent(match[2]) : undefined),
      )
        ? "内容已归档，请先在归档中心恢复该 Workspace"
        : "内容已归档，请先在归档中心恢复相关版本";
    if (
      match &&
      blocked(match[1] as "versions" | "requirements" | "workspaces", decodeURIComponent(match[2]))
    )
      return reply.code(409).send({ error: archivedError(), code: "ARCHIVED_READ_ONLY" });
    const body = (request.body || {}) as Row;
    if (
      blocked("versions", body.versionId) ||
      blocked("requirements", body.requirementId) ||
      blocked("workspaces", body.workspaceId) ||
      (Array.isArray(body.requirementIds) &&
        body.requirementIds.some((id) => blocked("requirements", id)))
    )
      return reply.code(409).send({
        error: ownWorkspaceArchive(db, body.workspaceId)
          ? "内容已归档，请先在归档中心恢复该 Workspace"
          : "不能修改或关联已归档内容，请先恢复版本",
        code: "ARCHIVED_READ_ONLY",
      });
    if (pathname === "/api/requirements/import" && Array.isArray(body.rows)) {
      for (const row of body.rows) {
        const existing = db
          .prepare("SELECT id FROM requirements WHERE key = ?")
          .get(String(row?.key || "")) as Row | undefined;
        if (existing && blocked("requirements", existing.id))
          return reply
            .code(409)
            .send({ error: "导入包含已归档需求 " + row.key + "，请先恢复相关版本" });
      }
    }
  });
  app.get("/api/versions/:id/archive-preview", async (request, reply) => {
    const result = impact(contexts.current().db, (request.params as { id: string }).id);
    return result || reply.code(404).send({ error: "版本不存在" });
  });
  for (const action of ["archive", "restore"] as const)
    app.post(`/api/versions/:id/${action}`, async (request, reply) => {
      const { db } = contexts.forWrite();
      const id = (request.params as { id: string }).id;
      const result = db.transaction(() => {
        const preview = impact(db, id);
        if (!preview) return { status: 404, error: "版本不存在" };
        if (
          action === "archive" &&
          !db.prepare("SELECT id FROM versions WHERE id=? AND published_at IS NOT NULL").get(id)
        )
          return { status: 409, error: "请先确认发布，再归档批次；归档不等于发布" };
        if (preview.busyJobs.length)
          return { status: 409, error: "关联内容有正在执行的任务，请等待任务结束后再归档或恢复" };
        const archivedAt =
          action === "archive" ? preview.version.archivedAt || new Date().toISOString() : null;
        db.prepare("UPDATE versions SET archived_at = ? WHERE id = ?").run(archivedAt, id);
        return { status: 200, id, archivedAt };
      })();
      return reply.code(result.status).send(result);
    });
  for (const action of ["archive", "restore"] as const)
    app.post(`/api/workspaces/:id/${action}`, async (request, reply) => {
      const { db } = contexts.forWrite();
      const id = (request.params as { id: string }).id;
      const result = db.transaction(() => {
        const workspace = db
          .prepare(
            "SELECT id, requirement_id AS requirementId, archived_at AS archivedAt FROM workspaces WHERE id = ?",
          )
          .get(id) as Row | undefined;
        if (!workspace) return { status: 404, error: "Workspace 不存在" };
        if (workspace.requirementId)
          return {
            status: 409,
            error: "已关联需求的 Workspace 随需求归档，请恢复对应版本或需求",
          };
        if (workspaceBusy(db, id))
          return {
            status: 409,
            error: "Workspace 有正在执行的任务，请等待任务结束后再归档或恢复",
          };
        const archivedAt =
          action === "archive" ? workspace.archivedAt || new Date().toISOString() : null;
        db.prepare("UPDATE workspaces SET archived_at = ? WHERE id = ?").run(archivedAt, id);
        return { status: 200, id, archivedAt };
      })();
      return reply.code(result.status).send(result);
    });
  app.get("/api/archives", async () => {
    const { db } = contexts.current();
    const versions = db
      .prepare(
        `SELECT v.id, v.name, v.notes_md AS notesMd, v.release_date AS releaseDate, v.archived_at AS archivedAt,
      (SELECT COUNT(*) FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
        WHERE vr.version_id = v.id AND r.cancelled_at IS NULL) AS requirementCount,
      (SELECT COUNT(*) FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
        JOIN workspaces w ON w.requirement_id = vr.requirement_id
        WHERE vr.version_id = v.id AND r.cancelled_at IS NULL) AS workspaceCount
      FROM versions v WHERE v.archived_at IS NOT NULL ORDER BY v.release_date IS NULL, v.release_date DESC, v.name`,
      )
      .all();
    const requirements = (
      db
        .prepare(
          `SELECT r.id, r.key, r.title, ar.archived_at AS archivedAt, r.cancelled_at AS cancelledAt,
      (SELECT MAX(v.release_date) FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = r.id) AS releaseDate
      FROM archived_requirements ar JOIN requirements r ON r.id = ar.id
      ORDER BY releaseDate IS NULL, releaseDate DESC, r.key`,
        )
        .all() as Row[]
    ).map((r) => {
      const workspaces = db
        .prepare("SELECT id, slug FROM workspaces WHERE requirement_id = ? ORDER BY slug")
        .all(r.id) as Array<{ id: string; slug: string }>;
      return {
        ...r,
        workspaces,
        workspaceId: workspaces[0]?.id || null,
        workspaceSlug: workspaces.map((workspace) => workspace.slug).join("、"),
        versions: db
          .prepare(
            "SELECT v.id, v.name, v.release_date AS releaseDate FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? ORDER BY v.release_date DESC, v.name",
          )
          .all(r.id),
        repositories: db
          .prepare(
            "SELECT DISTINCT repo.id, repo.alias FROM effective_requirement_repositories er JOIN repositories repo ON repo.id = er.repository_id WHERE er.requirement_id = ? ORDER BY repo.alias",
          )
          .all(r.id),
      };
    });
    const workspaces = db
      .prepare(
        `SELECT id, slug, description, kind, archived_at AS archivedAt FROM workspaces
      WHERE requirement_id IS NULL AND archived_at IS NOT NULL
      ORDER BY archived_at DESC, slug`,
      )
      .all();
    return { versions, requirements, workspaces };
  });
}
