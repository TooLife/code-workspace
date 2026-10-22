import type { AssistantGrant } from "@code-workspace/contracts";
import fs from "node:fs";
import path from "node:path";
import { checkedPath } from "./paths.ts";
import { StateStore, scopeKey } from "./state.ts";

export function localWorkspace(
  store: StateStore,
  grant: Pick<AssistantGrant, "userId" | "workbenchId">,
  id: string,
) {
  const mount = store.state.mounts[scopeKey(grant.workbenchId, grant.userId, id)];
  if (!mount) throw Object.assign(new Error("请先在当前电脑创建本地副本"), { statusCode: 404 });
  const file = checkedPath(mount.directory, mount.workspaceFile);
  const document = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(document.folders)) throw new Error("Workspace 文件格式无效");
  const folders = document.folders.map((folder: { path: string; name?: string }) => ({
    name: folder.name || "",
    path: (() => {
      const target = path.resolve(mount.directory, folder.path);
      const registered = Object.entries(store.state.repositories)
        .filter(([key]) => key.startsWith(scopeKey(grant.workbenchId, grant.userId, "")))
        .map(([, value]) => value);
      for (const root of [mount.directory, ...registered]) {
        try {
          return checkedPath(root, target);
        } catch {
          /* Try another explicitly authorized repository. */
        }
      }
      throw new Error("挂载路径超出已授权目录");
    })(),
  })) as Array<{ name: string; path: string }>;
  return { mount, file, document, folders };
}
