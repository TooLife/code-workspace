import { isForeignAbsolutePath, localWorkspaceMounted } from "@code-workspace/runtime";
import fs from "node:fs";
import path from "node:path";

export function writableRoot(preferred: string, serverParent: string): string {
  if (preferred && !isForeignAbsolutePath(preferred) && fs.existsSync(preferred)) return preferred;
  return serverParent;
}

export function presentedWorkspace(workspaceFile: string): {
  kind: "local" | "virtual";
  filePath: string;
  storedPath: string;
} {
  const storedPath = workspaceFile.startsWith("virtual:") ? "" : workspaceFile;
  const mounted = localWorkspaceMounted(workspaceFile);
  return {
    kind: mounted ? "local" : "virtual",
    filePath: mounted ? workspaceFile : "",
    storedPath,
  };
}

export function accountWorkspaceFile(root: string, slug: string): string {
  const locator = isForeignAbsolutePath(root) ? path.win32 : path;
  const folder = "cw-" + slug;
  return locator.join(root, folder, folder + ".code-workspace");
}
