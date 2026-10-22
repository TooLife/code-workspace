import type { WorkspaceDefinition } from "@code-workspace/contracts";
import { validateWorkspaceSlug } from "@code-workspace/core";
import { randomUUID } from "node:crypto";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { claimCreator } from "../accounts/service.ts";
import { requirementBindError } from "../requirements/queries.ts";
import { assistantStorage } from "./storage.ts";

export function definition(db: WorkbenchDatabase, id: string): WorkspaceDefinition {
  assistantStorage(db);
  const row = db
    .prepare(
      "SELECT id,slug,description,definition_revision AS revision FROM workspaces WHERE id=?",
    )
    .get(id) as Omit<WorkspaceDefinition, "repositories"> | undefined;
  if (!row) throw new Error("Workspace 不存在");
  const repositories = db
    .prepare(
      `SELECT wr.repository_id AS repositoryId, wr.mount_alias AS alias,
    COALESCE(r.remote_url,'') AS remoteUrl, wr.branch, wr.from_ref AS fromRef,
    wr.mode, wr.branch_action AS branchAction, COALESCE(wr.subpath,r.subpath,'') AS subpath FROM workspace_repositories wr
    JOIN repositories r ON r.id=wr.repository_id WHERE wr.workspace_id=? ORDER BY wr.sort_order`,
    )
    .all(id) as WorkspaceDefinition["repositories"];
  return { ...row, repositories };
}

export function registerDefinition(
  db: WorkbenchDatabase,
  userId: string,
  requestId: string,
  body: {
    slug: string;
    description?: string;
    requirementId?: string;
    repositories: Array<{
      repositoryId: string;
      branch: string;
      branchAction?: "existing" | "create";
      fromRef?: string;
      mode?: string;
      subpath?: string;
    }>;
  },
  updateId?: string,
) {
  assistantStorage(db);
  if (!requestId || requestId.length > 128) throw new Error("缺少有效请求 ID");
  const input = JSON.stringify(body);
  const previous = db
    .prepare(
      "SELECT workspace_id,input_json FROM workspace_requests WHERE user_id=? AND request_id=?",
    )
    .get(userId, requestId) as { workspace_id: string; input_json: string } | undefined;
  if (previous) {
    if (previous.input_json !== input) throw new Error("同一请求 ID 不能用于不同内容");
    return definition(db, previous.workspace_id);
  }
  if (
    !validateWorkspaceSlug(body.slug) ||
    !Array.isArray(body.repositories) ||
    (!updateId && !body.repositories.length)
  )
    throw new Error("请填写有效名称并选择仓库");
  if (db.prepare("SELECT id FROM workspaces WHERE slug=? AND id<>?").get(body.slug, updateId || ""))
    throw new Error("Workspace 名称已存在");
  if (body.requirementId && !updateId) {
    const error = requirementBindError(db, body.requirementId);
    if (error) throw new Error(error.error);
  }
  const ids = new Set<string>();
  const repositories = body.repositories.map((repo) => {
    const registered = db
      .prepare("SELECT alias,subpath FROM repositories WHERE id=?")
      .get(repo.repositoryId) as { alias: string; subpath: string } | undefined;
    if (!registered || ids.has(repo.repositoryId)) throw new Error("仓库不存在或重复");
    ids.add(repo.repositoryId);
    if (repo.branchAction && !["existing", "create"].includes(repo.branchAction))
      throw new Error("分支操作无效");
    if (repo.branchAction === "create" && !repo.fromRef?.trim())
      throw new Error("创建分支必须指定 From");
    if (
      !repo.branch ||
      repo.branch.startsWith("-") ||
      /[\s~^:?*\[\\\x00-\x1f]|\.\.|@\{|\/$/.test(repo.branch)
    )
      throw new Error("分支无效");
    if (repo.fromRef && (repo.fromRef.startsWith("-") || /[\s\x00]/.test(repo.fromRef)))
      throw new Error("From 无效");
    if (!["worktree", "checkout"].includes(repo.mode || "worktree"))
      throw new Error("挂载模式无效");
    if (
      repo.subpath &&
      (/^(\/|\\|[A-Za-z]:)/.test(repo.subpath) || repo.subpath.split(/[\\/]/).includes(".."))
    )
      throw new Error("子目录无效");
    return { ...repo, subpath: repo.subpath ?? registered.subpath, alias: registered.alias };
  });
  const id = updateId || randomUUID(),
    timestamp = new Date().toISOString();
  db.transaction(() => {
    if (updateId) {
      if (
        !db
          .prepare(
            "UPDATE workspaces SET slug=?,description=?,snapshot_json=?,definition_revision=definition_revision+1,updated_at=?,mtime=? WHERE id=?",
          )
          .run(
            body.slug,
            body.description || "",
            JSON.stringify({ repositories }),
            timestamp,
            Date.now(),
            id,
          ).changes
      )
        throw new Error("Workspace 不存在");
      db.prepare("DELETE FROM workspace_repositories WHERE workspace_id=?").run(id);
    } else
      db.prepare(
        "INSERT INTO workspaces(id,slug,workspace_file,description,mtime,requirement_id,snapshot_json,updated_at,kind) VALUES (?,?,?,?,?,?,?,?,'virtual')",
      ).run(
        id,
        body.slug,
        "virtual:" + id,
        body.description || "",
        Date.now(),
        body.requirementId || null,
        JSON.stringify({ repositories }),
        timestamp,
      );
    repositories.forEach((repo, index) =>
      db
        .prepare(
          "INSERT INTO workspace_repositories(workspace_id,repository_id,mount_alias,folder_path,branch,from_ref,mode,path_exists,sort_order,subpath,branch_action) VALUES (?,?,?,'',?,?,?,0,?,?,?)",
        )
        .run(
          id,
          repo.repositoryId,
          repo.alias,
          repo.branch,
          repo.fromRef || "",
          repo.mode || "worktree",
          index,
          repo.subpath,
          repo.branchAction || null,
        ),
    );
    claimCreator(db, id, userId);
    db.prepare("INSERT INTO workspace_requests VALUES (?,?,?,?)").run(userId, requestId, id, input);
  })();
  return definition(db, id);
}
