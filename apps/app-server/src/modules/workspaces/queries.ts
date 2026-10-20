import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { type JsonObject } from "../../shared/json.ts";
import { existingMountFolder } from "../commits/service.ts";
export function workspaceRepositories(db: WorkbenchDatabase, workspaceId: string): JsonObject[] {
  return (
    db
      .prepare(
        "SELECT wr.repository_id AS repositoryId, wr.mount_alias AS alias, wr.folder_path AS folderPath, wr.branch, wr.from_ref AS fromBranch, wr.mode AS fromMode, wr.path_exists AS pathExists, r.commit_compare_branch AS commitCompareBranch FROM workspace_repositories wr JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id = ? ORDER BY wr.sort_order",
      )
      .all(workspaceId) as JsonObject[]
  ).map((repo) => {
    const folderPath = existingMountFolder(
      db,
      String(repo.repositoryId || ""),
      String(repo.branch || ""),
      String(repo.folderPath || ""),
    );
    return { ...repo, folderPath, pathExists: Boolean(folderPath) };
  });
}
