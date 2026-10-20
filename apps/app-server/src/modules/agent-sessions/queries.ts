import { workspaceLocalFile } from "@code-workspace/runtime";
import os from "node:os";
import path from "node:path";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { listAgentSessions, type AgentSessionRecord } from "./service.ts";

export function workspaceAgentSessions(
  db: WorkbenchDatabase,
  id: string,
  root: string,
):
  | { linked: boolean; sessions: AgentSessionRecord[] }
  | { error: { status: number; body: { error: string } } } {
  const row = db.prepare("SELECT slug, workspace_file FROM workspaces WHERE id = ?").get(id) as
    { slug: string; workspace_file: string } | undefined;
  if (!row) return { error: { status: 404, body: { error: "Workspace 不存在" } } };
  const filePath = workspaceLocalFile(root, row.workspace_file, row.slug);
  if (!filePath) return { linked: false, sessions: [] };
  const mounts = db
    .prepare("SELECT folder_path FROM workspace_repositories WHERE workspace_id = ?")
    .all(id) as Array<{ folder_path: string }>;
  return {
    linked: true,
    sessions: listAgentSessions(os.homedir(), {
      containerDir: path.dirname(filePath),
      workspaceFile: filePath,
      mountPaths: mounts.map((mount) => mount.folder_path),
    }),
  };
}
