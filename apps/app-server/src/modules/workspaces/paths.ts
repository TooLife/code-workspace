import { isForeignAbsolutePath } from "@code-workspace/runtime";
import fs from "node:fs";
import path from "node:path";

export function workspaceRootError(root: string): { code: string; error: string } | null {
  if (!root.trim())
    return { code: "WORKSPACE_ROOT_REQUIRED", error: "请先配置 Workspace 根目录，未创建任何资源" };
  if (isForeignAbsolutePath(root))
    return {
      code: "WORKSPACE_ROOT_FOREIGN",
      error: "所选根目录属于另一系统，当前服务无法在该目录执行创建；未回退到服务端目录",
    };
  if (!path.isAbsolute(root) || root.includes("\0"))
    return { code: "WORKSPACE_ROOT_INVALID", error: "Workspace 根目录必须是有效的绝对目录" };
  try {
    if (!fs.statSync(root).isDirectory())
      return { code: "WORKSPACE_ROOT_INVALID", error: "Workspace 根目录不是目录" };
    fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return {
      code: "WORKSPACE_ROOT_UNAVAILABLE",
      error: "Workspace 根目录不存在或当前服务无权访问、写入；未回退到服务端目录",
    };
  }
  return null;
}

export function presentedWorkspace(_workspaceFile: string): {
  kind: "local" | "virtual";
  filePath: string;
  storedPath: string;
} {
  const storedPath = "";
  return {
    kind: "virtual",
    filePath: "",
    storedPath,
  };
}
