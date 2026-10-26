import type { AssistantGrant, WorkspaceMount } from "@code-workspace/contracts";
import fs from "node:fs";
import path from "node:path";
import { checkedPath } from "./paths.ts";
import { StateStore, scopeKey } from "./state.ts";

export interface LocalWorkspaceFolder {
  name: string;
  path: string;
  exists: boolean;
}

/** Resolve one folder without requiring it to exist yet; containment checks still apply. */
function resolveFolder(target: string, authorizedRoots: string[]): string {
  for (const root of authorizedRoots) {
    try {
      return checkedPath(root, target, false);
    } catch {
      /* Try another explicitly authorized repository. */
    }
  }
  throw new Error("挂载路径超出已授权目录");
}

export function localWorkspace(
  store: StateStore,
  grant: Pick<AssistantGrant, "userId" | "workbenchId">,
  id: string,
): {
  mount: WorkspaceMount;
  file: string;
  document: {
    folders?: Array<{ path: string; name?: string }>;
    settings?: Record<string, unknown>;
  } | null;
  folders: LocalWorkspaceFolder[];
} {
  const mount = store.state.mounts[scopeKey(grant.workbenchId, grant.userId, id)];
  if (!mount) throw Object.assign(new Error("请先在当前电脑创建本地副本"), { statusCode: 404 });
  if (!fs.existsSync(mount.directory))
    throw Object.assign(new Error("本地目录不存在"), { statusCode: 404 });
  const file = mount.workspaceFile;
  const document = (() => {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed.folders)) throw new Error("Workspace 文件格式无效");
    return parsed;
  })();
  const registered = Object.entries(store.state.repositories)
    .filter(([key]) => key.startsWith(scopeKey(grant.workbenchId, grant.userId, "")))
    .map(([, value]) => value);
  const authorizedRoots = [mount.directory, ...registered];
  const entries: Array<{ name: string; target: string }> = document
    ? document.folders!.map((folder: { path: string; name?: string }) => ({
        name: folder.name || "",
        target: path.resolve(mount.directory, folder.path),
      }))
    : (mount.aliases ?? []).map((alias) => ({
        name: alias,
        target: path.resolve(mount.directory, alias),
      }));
  const folders = entries.map((entry) => {
    const resolved = resolveFolder(entry.target, authorizedRoots);
    return { name: entry.name, path: resolved, exists: fs.existsSync(resolved) };
  });
  return { mount, file, document, folders };
}
