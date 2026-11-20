import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  agentSessionTarget,
  listAgentSessions,
  openAgentSession,
} from "../../../packages/runtime/src/agent-sessions/service.ts";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import {
  branchHasChanges,
  readRemoteBranchCommits,
  readWorkspaceCommits,
} from "../../../packages/runtime/src/git/commits.ts";
import { mergeMountedBranch } from "../../../packages/runtime/src/git/merge-branch.ts";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import { requestGrant } from "./routes.ts";
import { StateStore, scopeKey } from "./state.ts";
import { localWorkspace } from "./workspace-files.ts";

export function registerQueryRoutes(app: FastifyInstance, store: StateStore) {
  const git = <T>(fn: () => Promise<T>) => gitExecution.run({ executable: store.state.git }, fn);
  // Clones the assistant made itself under `<root>/.cwm/` are caches, not the user's
  // repository. Reporting them made the create dialog show that internal path as the source.
  // Registered paths are stored realpath-resolved, so the root must be resolved the same way.
  const cachePath = (root: string, target: string) => {
    let resolved = root;
    try {
      resolved = fs.realpathSync(root);
    } catch {
      /* A missing root simply means nothing can match below it. */
    }
    return target.startsWith(path.join(resolved, ".cwm") + path.sep);
  };
  app.get("/v1/repositories", async (request) => {
    const grant = requestGrant(request);
    const prefix = scopeKey(grant.workbenchId, grant.userId, "");
    const root = store.state.root;
    return Object.entries(store.state.repositories)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, path]) => ({ id: key.slice(prefix.length), path }))
      .filter((entry) => !cachePath(root, entry.path));
  });
  app.post("/v1/repositories/inspect", async (request) => {
    const body = request.body as { path: string };
    // This is an explicit user directory selection, never a command or arbitrary Git argument.
    const path = body.path;
    if (!path || !(await import("node:path")).default.isAbsolute(path))
      throw new Error("请选择绝对路径");
    return git(async () => ({
      root: await runGit(path, ["rev-parse", "--show-toplevel"]),
      remoteUrl: (await runGit(path, ["remote", "get-url", "origin"]).catch(() => "")).replace(
        /(https?:\/\/)[^/@\s]+@/gi,
        "$1",
      ),
      branches: (
        await runGit(path, [
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads",
          "refs/remotes/origin",
        ])
      ).split("\n"),
    }));
  });
  app.get("/v1/workspaces/:id/local-detail", async (request) => {
    const id = (request.params as { id: string }).id;
    const { mount, folders } = localWorkspace(store, requestGrant(request), id);
    return { ...mount, folders };
  });
  /**
   * Which mounts actually carry work. A version lists every repository its requirements touch,
   * but a branch still sitting on its comparison branch is context, not something to ship.
   * Unresolvable entries come back as changed so a missing clone cannot shrink a release.
   */
  app.post("/v1/versions/branch-activity", async (request) => {
    const grant = requestGrant(request);
    const body = request.body as {
      branches?: Array<{ repositoryId?: string; branch?: string; compareBranch?: string }>;
    };
    if (!Array.isArray(body?.branches)) throw new Error("分支列表无效");
    const active: string[] = [];
    for (const item of body.branches) {
      const repositoryId = String(item?.repositoryId || "");
      const branch = String(item?.branch || "");
      if (!repositoryId || !branch) continue;
      const path =
        store.state.repositories[scopeKey(grant.workbenchId, grant.userId, repositoryId)];
      const changed = await git(() =>
        branchHasChanges(path || "", branch, String(item?.compareBranch || "")),
      );
      if (changed) active.push(repositoryId + "\u0000" + branch);
    }
    return { active };
  });
  app.get("/v1/workspaces/:id/repositories/:index/commits", async (request) => {
    const { id, index } = request.params as { id: string; index: string };
    const query = request.query as {
      offset?: string;
      refresh?: string;
      compareBranch?: string;
      branch?: string;
      remoteUrl?: string;
    };
    if (!/^\d+$/.test(index) || !/^\d+$/.test(query.offset || "0")) throw new Error("分页参数无效");
    const refresh = query.refresh === "true";
    const offset = Number(query.offset || 0);
    let folderPath = "";
    try {
      const { folders } = localWorkspace(store, requestGrant(request), id);
      if (folders[Number(index)]?.exists) folderPath = folders[Number(index)].path;
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
    if (folderPath)
      return git(() =>
        readWorkspaceCommits(
          { folder_path: folderPath, commit_compare_branch: query.compareBranch },
          offset,
          refresh,
        ),
      );
    const remoteUrl = String(query.remoteUrl || "");
    if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|git@[^:]+:)/.test(remoteUrl))
      throw Object.assign(new Error("虚拟仓库没有可拉取的远程地址"), { statusCode: 404 });
    return git(() =>
      readRemoteBranchCommits(
        path.join(store.directory, "commit-cache"),
        remoteUrl,
        String(query.branch || ""),
        query.compareBranch,
        offset,
        refresh,
      ),
    );
  });
  app.post("/v1/workspaces/:id/repositories/:index/merge", async (request) => {
    const { id, index } = request.params as { id: string; index: string };
    const body = request.body as { target?: string; branch?: string };
    if (!/^\d+$/.test(index)) throw new Error("仓库序号无效");
    const { folders } = localWorkspace(store, requestGrant(request), id);
    const folder = folders[Number(index)];
    if (!folder?.exists) throw Object.assign(new Error("挂载仓库不存在"), { statusCode: 404 });
    return git(() =>
      mergeMountedBranch(folder.path, String(body.branch || ""), String(body.target || "")),
    );
  });
  /** 用助手所在电脑的用户目录和这个 Workspace 的本机副本过滤会话。 */
  function sessions(request: Parameters<typeof requestGrant>[0]) {
    const { id } = request.params as { id: string };
    const local = localWorkspace(store, requestGrant(request), id);
    return listAgentSessions(os.homedir(), {
      containerDir: local.mount.directory,
      workspaceFile: local.file,
      mountPaths: local.folders.map((folder) => folder.path),
    });
  }
  app.get("/v1/workspaces/:id/agent-sessions", async (request) => ({
    linked: true,
    sessions: sessions(request),
  }));
  app.post("/v1/workspaces/:id/agent-sessions/open", async (request) => {
    const body = request.body as { tool: string; id: string };
    const session = sessions(request).find(
      (item) => item.id === body.id && item.tool === body.tool,
    );
    const target = session && agentSessionTarget(session);
    if (!target) throw new Error("会话不存在或不属于此 Workspace");
    await openAgentSession(target);
    return { opened: true, tool: session.tool };
  });
}
