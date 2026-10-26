import type { FastifyInstance } from "fastify";
import path from "node:path";
import { gitExecution } from "../../../packages/runtime/src/git/context.ts";
import { removeLocalWorkspace } from "../../../packages/runtime/src/workspaces/delete.ts";
import { LocalJobs } from "./jobs.ts";
import { requestGrant } from "./routes.ts";
import { StateStore, scopeKey } from "./state.ts";
import { localWorkspace } from "./workspace-files.ts";

import { queueMountReceipt, syncMountReceipts } from "./mount-receipts.ts";

export function registerDeleteRoute(app: FastifyInstance, store: StateStore, jobs: LocalJobs) {
  app.delete("/v1/workspaces/:id", async (request) =>
    jobs.exclusive(async () => {
      const grant = requestGrant(request);
      const { id } = request.params as { id: string };
      const body = request.body as { confirmation: string; discardChanges?: boolean };
      let local;
      try {
        local = localWorkspace(store, grant, id);
      } catch (error) {
        throw Object.assign(error as Error, { statusCode: 409 });
      }
      const definition =
        store.state.jobs[
          Object.keys(store.state.jobs).find(
            (key) =>
              store.state.jobs[key].input.workspaceId === id &&
              store.state.jobs[key].userId === grant.userId &&
              store.state.jobs[key].workbenchId === grant.workbenchId,
          ) || ""
        ]?.intent.definition;
      const slug =
        definition?.slug ||
        local.document?.settings?.["codeWorkspace.name"] ||
        path.basename(local.mount.directory).replace(/^(cw-|requirements-)/, "");
      if (!slug || body.confirmation !== slug) throw new Error("请输入完整 Workspace 名称确认移除");
      const otherMounts = Object.values(store.state.mounts)
        .filter((mount) => mount !== local.mount)
        .flatMap((mount) => {
          try {
            return localWorkspace(
              store,
              { ...grant, userId: mount.userId, workbenchId: mount.workbenchId },
              mount.workspaceId,
            ).folders.map((folder) => ({
              folder_path: folder.path,
              workspaceId: mount.workspaceId,
            }));
          } catch {
            return [{ folder_path: mount.directory, workspaceId: mount.workspaceId }];
          }
        });
      const removalKey = scopeKey(grant.workbenchId, grant.userId, id);
      store.state.removals[removalKey] = local.mount;
      store.save();
      let result;
      try {
        result = gitExecution.run({ executable: store.state.git }, () =>
          removeLocalWorkspace({
            id,
            parentDirectory: local.mount.managedRoot || store.state.root,
            workspaceFile: local.file,
            backupDirectory: store.directory,
            mounts: local.folders.map((folder) => ({ folder_path: folder.path })),
            otherMounts,
            discardChanges: body.discardChanges === true,
          }),
        );
      } catch (error) {
        throw Object.assign(error as Error, { statusCode: 409 });
      }
      if (result.deleted) {
        delete store.state.mounts[removalKey];
        delete store.state.removals[removalKey];
        queueMountReceipt(store, local.mount, "removed");
        await syncMountReceipts(store);
      }
      if (!result.deleted) {
        delete store.state.removals[removalKey];
        store.save();
      }
      return result;
    }),
  );
}
