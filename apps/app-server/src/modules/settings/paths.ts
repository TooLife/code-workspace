import { isForeignAbsolutePath } from "@code-workspace/runtime";
import fs from "node:fs";
import path from "node:path";

export function storedPath(value: string): path.PlatformPath {
  if (!isForeignAbsolutePath(value)) return path;
  return process.platform === "win32" ? path.posix : path.win32;
}

export function userSettingPaths(parentFolder: string, serverParent: string) {
  const locator = storedPath(parentFolder);
  return {
    database: path.join(serverParent, ".workbench", "workbench.sqlite"),
    reports: parentFolder ? locator.join(parentFolder, ".workbench", "reports") : "",
    backups: parentFolder ? locator.join(parentFolder, ".workbench", "backups") : "",
    workspaces: parentFolder,
  };
}

export function userRootError(value: string): string | null {
  if (!value || isForeignAbsolutePath(value)) return null;
  if (!path.isAbsolute(value) || !fs.existsSync(value) || !fs.statSync(value).isDirectory())
    return "工作台根目录必须是已存在的绝对目录";
  return null;
}

export function userSourceError(source: string): string | null {
  if (isForeignAbsolutePath(source)) return null;
  if (!path.isAbsolute(source) || !fs.existsSync(source))
    return `导入路径不存在或不是绝对路径：${source}`;
  const stat = fs.statSync(source);
  if (!stat.isDirectory() && !(stat.isFile() && source.endsWith(".code-workspace")))
    return `导入文件必须是 .code-workspace：${source}`;
  return null;
}
