import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { parseJson, type JsonObject } from "../../shared/json.ts";
export function validReleaseDate(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function requirementVersions(db: WorkbenchDatabase, id: string): JsonObject[] {
  return db
    .prepare(
      "SELECT v.id, v.name, v.release_date AS releaseDate, v.published_at AS publishedAt FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? ORDER BY v.release_date IS NULL, v.release_date, v.name",
    )
    .all(id) as JsonObject[];
}

export function versionOwnershipError(
  db: WorkbenchDatabase,
  ids: unknown,
  versionId: string,
): string | null {
  if (
    !Array.isArray(ids) ||
    ids.some((id) => typeof id !== "string" || !id) ||
    new Set(ids).size !== ids.length
  )
    return "需求列表无效或包含重复需求";
  for (const id of ids) {
    const requirement = db.prepare("SELECT key FROM requirements WHERE id = ?").get(id) as
      { key: string } | undefined;
    if (!requirement) return "需求不存在：" + id;
    const owner = db
      .prepare(
        "SELECT v.name FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? AND vr.version_id != ?",
      )
      .get(id, versionId) as { name: string } | undefined;
    if (owner)
      return (
        requirement.key + " 已关联版本 " + owner.name + "，一个需求只能属于一个版本，请先解除原关联"
      );
  }
  return null;
}

export function versionDetail(db: WorkbenchDatabase, id: string): JsonObject | undefined {
  const version = db.prepare("SELECT * FROM versions WHERE id = ?").get(id) as
    JsonObject | undefined;
  if (!version) return undefined;
  // Cancelled requirements are archived, so they leave the version's working list.
  const requirements = db
    .prepare(
      `
    SELECT r.id, r.key, r.title, vr.sort_order
    FROM version_requirements vr JOIN requirements r ON r.id = vr.requirement_id
    WHERE vr.version_id = ? AND r.cancelled_at IS NULL ORDER BY vr.sort_order, r.key
  `,
    )
    .all(id) as JsonObject[];
  const repositoryRows = (
    db
      .prepare(
        `
    SELECT r.id, r.alias, r.canonical_path AS path,
      r.commit_compare_branch AS commitCompareBranch,
      json_group_array(DISTINCT er.branch) AS branch_json
    FROM version_requirements vr
    JOIN requirements req ON req.id = vr.requirement_id AND req.cancelled_at IS NULL
    JOIN effective_requirement_repositories er ON er.requirement_id = vr.requirement_id
    JOIN repositories r ON r.id = er.repository_id
    WHERE vr.version_id = ? GROUP BY r.id ORDER BY r.alias
  `,
      )
      .all(id) as JsonObject[]
  ).map(({ branch_json, ...repo }) => {
    const branches = parseJson<string[]>(branch_json, []);
    return {
      ...repo,
      branches: branches.filter(Boolean).sort(),
      hasUnknownBranch: branches.includes(""),
    };
  });
  const audit = db
    .prepare(
      "SELECT id, result, report_md, created_at FROM audit_runs WHERE version_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(id);
  return {
    id: version.id,
    archivedAt: version.archived_at,
    publishedAt: version.published_at,
    scheduleOrder: version.schedule_order,
    name: version.name,
    notesMd: version.notes_md,
    releaseDate: version.release_date,
    createdAt: version.created_at,
    updatedAt: version.updated_at,
    requirements,
    repositories: repositoryRows,
    latestAudit: audit ?? null,
  };
}
