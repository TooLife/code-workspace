import type { WorkspaceDefinition } from "@code-workspace/contracts";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../../../packages/runtime/src/git/commands.ts";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import {
  parseWorkspaceFile,
  scanWorkspacePaths,
  scanWorkspaces,
} from "../../../packages/runtime/src/workspaces/indexing.ts";
import { LocalJobs } from "./jobs.ts";
import { requestGrant } from "./routes.ts";
import { StateStore, scopeKey } from "./state.ts";

import { queueMountReceipt, syncMountReceipts } from "./mount-receipts.ts";

export function registerImportRoutes(app: FastifyInstance, store: StateStore, jobs: LocalJobs) {
  const candidates = () =>
    [...scanWorkspaces(store.state.root), ...scanWorkspacePaths(store.state.workspaceSources)]
      .map((item) => parseWorkspaceFile(item.filePath))
      .filter((item) => item !== null);
  app.get("/v1/imports", async () =>
    gitExecution.run({ executable: store.state.git }, async () => {
      const results = [];
      for (const item of candidates()) {
        const repositories = [];
        for (const repo of item.repositories) {
          const branch = await runGit(repo.folderPath, ["branch", "--show-current"]).catch(
            () => "",
          );
          const configured = await runGit(repo.folderPath, [
            "config",
            "--get",
            "remote.origin.url",
          ]).catch(() => "");
          const remoteUrl = /^(https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(configured)
            ? configured.replace(/(https?:\/\/)[^/@\s]+@/g, "$1")
            : "";
          repositories.push({
            alias: repo.alias,
            branch,
            remoteUrl,
            mode: repo.fromMode,
            fromRef: repo.fromBranch,
          });
        }
        results.push({
          file: item.filePath,
          slug: item.slug,
          description: item.description,
          repositories,
        });
      }
      return results;
    }),
  );
  app.post("/v1/imports/adopt", async (request) =>
    jobs.exclusive(async () => {
      const grant = requestGrant(request);
      const body = request.body as { file: string; definition: WorkspaceDefinition };
      const found = candidates().find(
        (item) => fs.realpathSync(item.filePath) === fs.realpathSync(body.file),
      );
      const workspace = found && parseWorkspaceFile(body.file);
      if (!workspace) throw new Error("文件不在已配置的导入范围，请先在设置页登记路径");
      if (workspace.repositories.length !== body.definition.repositories.length)
        throw new Error("本机与共享定义的仓库数量不一致，请核对后重试");
      const registrations: Record<string, string> = {};
      await gitExecution.run({ executable: store.state.git }, async () => {
        for (const repo of body.definition.repositories) {
          const local = workspace.repositories.find((item) => item.alias === repo.alias);
          if (!local?.folderPath) throw new Error("缺少本机仓库：" + repo.alias);
          const root = fs.realpathSync(
            await runGit(local.folderPath, ["rev-parse", "--show-toplevel"]),
          );
          if ((await runGit(root, ["branch", "--show-current"])) !== repo.branch)
            throw new Error(repo.alias + " 的实际分支与共享定义不一致");
          const remote = (
            await runGit(root, ["config", "--get", "remote.origin.url"]).catch(() => "")
          ).replace(/(https?:\/\/)[^/@\s]+@/g, "$1");
          if (repo.remoteUrl && remote !== repo.remoteUrl)
            throw new Error(repo.alias + " 的远程仓库身份与共享定义不一致");
          registrations[scopeKey(grant.workbenchId, grant.userId, repo.repositoryId)] = root;
        }
      });
      const file = fs.realpathSync(body.file);
      const mount = {
        workspaceId: body.definition.id,
        workbenchId: grant.workbenchId,
        userId: grant.userId,
        revision: body.definition.revision,
        workspaceFile: file,
        directory: path.dirname(file),
        verifiedAt: new Date().toISOString(),
      };
      store.state.mounts[scopeKey(grant.workbenchId, grant.userId, body.definition.id)] = mount;
      Object.assign(store.state.repositories, registrations);
      queueMountReceipt(store, mount, "ready");
      await syncMountReceipts(store);
      return mount;
    }),
  );
}
