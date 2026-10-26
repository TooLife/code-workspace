import { isForeignAbsolutePath } from "@code-workspace/runtime";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import { readWorkspaceCommits } from "../../../../../packages/runtime/src/git/commits.ts";
import type { WorkbenchContextManager } from "../../infrastructure/context.ts";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";

export function existingMountFolder(
  db: WorkbenchDatabase,
  repositoryId: string,
  branch: string,
  folderPath: string,
): string {
  if (folderPath && !isForeignAbsolutePath(folderPath) && fs.existsSync(folderPath))
    return folderPath;
  const rows = db
    .prepare(
      "SELECT folder_path AS folderPath FROM workspace_repositories WHERE repository_id = ? AND branch = ? AND folder_path != ''",
    )
    .all(repositoryId, branch) as Array<{ folderPath: string }>;
  return (
    rows.find(
      (row) =>
        row.folderPath && !isForeignAbsolutePath(row.folderPath) && fs.existsSync(row.folderPath),
    )?.folderPath || ""
  );
}

export {
  normalizeCommitCompareBranch,
  readWorkspaceCommits,
} from "../../../../../packages/runtime/src/git/commits.ts";
type Mount = { folder_path: string; commit_compare_branch?: string };
export function registerWorkspaceCommits(app: FastifyInstance, contexts: WorkbenchContextManager) {
  app.get("/api/workspaces/:id/repositories/:index/commits", async (request, reply) => {
    const { db } = contexts.current();
    const { id, index } = request.params as { id: string; index: string };
    const { offset = "0", refresh } = request.query as { offset?: string; refresh?: string };
    if (
      !/^\d+$/.test(index) ||
      !/^\d+$/.test(offset) ||
      !Number.isSafeInteger(Number(index)) ||
      !Number.isSafeInteger(Number(offset))
    )
      return reply.code(400).send({ error: "提交分页参数无效" });
    const workspace = db.prepare("SELECT id FROM workspaces WHERE id=?").get(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace 不存在" });
    const mount = db
      .prepare(
        "SELECT wr.folder_path, wr.repository_id, wr.branch, r.commit_compare_branch FROM workspace_repositories wr JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id=? ORDER BY wr.sort_order LIMIT 1 OFFSET ?",
      )
      .get(id, Number(index)) as (Mount & { repository_id: string; branch: string }) | undefined;
    if (!mount) return reply.code(404).send({ error: "挂载仓库不存在" });
    return readWorkspaceCommits(
      {
        ...mount,
        folder_path: existingMountFolder(db, mount.repository_id, mount.branch, mount.folder_path),
      },
      Number(offset),
      refresh === "true",
    );
  });
}
