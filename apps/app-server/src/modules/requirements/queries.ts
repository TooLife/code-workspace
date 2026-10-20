import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { type JsonObject } from "../../shared/json.ts";
import { archiveState } from "../archive/routes.ts";
import { requirementVersions } from "../releases/queries.ts";
import { presentedWorkspace } from "../workspaces/paths.ts";
import { workspaceRepositories } from "../workspaces/queries.ts";
export function requirementBindError(db: WorkbenchDatabase, requirementId: string) {
  if (!db.prepare("SELECT id FROM requirements WHERE id=?").get(requirementId))
    return { status: 404, error: "需求不存在" };
  if (archiveState(db, "requirements", requirementId))
    return { status: 409, error: "已归档需求不能关联" };
}

export function requirementWorkspaceList(
  db: WorkbenchDatabase,
  requirementId: string,
  _root: string,
) {
  return (
    db
      .prepare("SELECT * FROM workspaces WHERE requirement_id = ? ORDER BY kind = 'virtual', slug")
      .all(requirementId) as JsonObject[]
  ).map((workspace) => ({
    id: workspace.id,
    archivedAt: archiveState(db, "workspaces", String(workspace.id)),
    slug: workspace.slug,
    description: String(workspace.description || ""),
    ...presentedWorkspace(String(workspace.workspace_file || "")),
    repositories: workspaceRepositories(db, String(workspace.id)),
  }));
}

export function attachRequirementWorkspaces<T extends JsonObject>(
  db: WorkbenchDatabase,
  rows: T[],
  _root: string,
) {
  const grouped = new Map<string, Array<{ id: string; slug: string; kind: string }>>();
  for (const link of db
    .prepare(
      "SELECT id, requirement_id AS requirementId, slug, kind, workspace_file AS workspaceFile FROM workspaces WHERE requirement_id IS NOT NULL ORDER BY kind = 'virtual', slug",
    )
    .all() as Array<{
    id: string;
    requirementId: string;
    slug: string;
    kind: string;
    workspaceFile: string;
  }>) {
    const links = grouped.get(link.requirementId) ?? [];
    links.push({ id: link.id, slug: link.slug, kind: presentedWorkspace(link.workspaceFile).kind });
    grouped.set(link.requirementId, links);
  }
  return rows.map((row) => {
    const workspaces = grouped.get(String(row.id)) ?? [];
    const primary = workspaces.find((item) => item.kind === "local") || workspaces[0];
    return {
      ...row,
      workspaces,
      workspaceId: primary?.id ?? null,
      workspaceSlug: workspaces.map((item) => item.slug).join("、"),
      workspaceKind: primary?.kind ?? null,
    };
  });
}

export function requirementDetail(
  db: WorkbenchDatabase,
  id: string,
  root: string,
): JsonObject | undefined {
  const requirement = db.prepare("SELECT * FROM requirements WHERE id = ?").get(id) as
    JsonObject | undefined;
  if (!requirement) return undefined;
  const repositories = db
    .prepare(
      `
    SELECT rr.*, r.alias, r.canonical_path AS path, r.remote_url AS remoteUrl
    FROM requirement_repositories rr
    JOIN repositories r ON r.id = rr.repository_id
    WHERE rr.requirement_id = ? ORDER BY r.alias
  `,
    )
    .all(id) as JsonObject[];
  const acceptanceItems = db
    .prepare("SELECT * FROM acceptance_items WHERE requirement_id = ? ORDER BY sort_order, id")
    .all(id) as JsonObject[];
  const workspaces = requirementWorkspaceList(db, id, root);
  return {
    id: requirement.id,
    archivedAt: archiveState(db, "requirements", id),
    key: requirement.key,
    title: requirement.title,
    contentMd: requirement.content_md,
    versions: requirementVersions(db, id),
    createdAt: requirement.created_at,
    updatedAt: requirement.updated_at,
    repositories: repositories.map((repo) => ({
      repositoryId: repo.repository_id,
      alias: repo.alias,
      path: repo.path,
      remoteUrl: repo.remoteUrl,
      branch: repo.branch,
      fromRef: repo.from_ref,
      mode: repo.mode,
      subpath: repo.subpath,
    })),
    acceptanceItems: acceptanceItems.map((item) => ({
      id: item.id,
      content: item.content,
      checkedAt: item.checked_at,
      checkedBy: item.checked_by,
    })),
    workspaces,
    workspace: workspaces[0] ?? null,
  };
}

export function publishedRequirementVersion(db: WorkbenchDatabase, id: string) {
  return db
    .prepare(
      "SELECT v.name FROM version_requirements vr JOIN versions v ON v.id = vr.version_id WHERE vr.requirement_id = ? AND v.published_at IS NOT NULL",
    )
    .get(id) as { name: string } | undefined;
}

export function busyRequirementJob(db: WorkbenchDatabase, id: string) {
  return db
    .prepare(
      "SELECT id FROM jobs WHERE state IN ('pending', 'running') AND json_extract(input_json, '$.requirementId') = ?",
    )
    .get(id) as { id: string } | undefined;
}
