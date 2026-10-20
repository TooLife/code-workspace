import type { RepositoryMode } from "@code-workspace/contracts";
import { isForeignAbsolutePath } from "@code-workspace/runtime";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { WorkbenchDatabase } from "../../infrastructure/database.ts";
import { type JsonObject } from "../../shared/json.ts";
import { normalizeCommitCompareBranch } from "../commits/service.ts";
export function validGitRef(value: string): boolean {
  try {
    execFileSync("git", ["check-ref-format", "--branch", value], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function parseRemoteUrl(value: string) {
  if (!value) return true;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^/].+/.test(value) && !value.includes("::")) return true;
  try {
    const url = new URL(value);
    return (
      ["https:", "ssh:"].includes(url.protocol) &&
      Boolean(url.hostname) &&
      url.pathname.length > 1 &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "ssh:" || !url.username)
    );
  } catch {
    return false;
  }
}

export function parseRepositoryWrite(body: {
  alias?: string;
  path?: string;
  subpath?: string;
  remoteUrl?: string;
  reviewEnabled?: boolean;
  commitCompareBranch?: string;
}) {
  const commitCompareBranch = normalizeCommitCompareBranch(body.commitCompareBranch);
  if (!commitCompareBranch)
    return { error: "Commit 对比分支无效，请填写远端分支名，如 production 或 origin/main" };
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  const localPath = typeof body.path === "string" ? body.path.trim() : "";
  const subpath = typeof body.subpath === "string" ? body.subpath.trim() : "";
  const remoteUrl = typeof body.remoteUrl === "string" ? body.remoteUrl.trim() : "";
  if (!/^[A-Za-z0-9._-]+$/.test(alias))
    return { error: "仓库别名无效，仅支持字母、数字、点、下划线和短横线" };
  if (body.reviewEnabled !== undefined && typeof body.reviewEnabled !== "boolean")
    return { error: "审查开关格式无效" };
  if (!localPath && !remoteUrl) return { error: "请配置本地路径或远程仓库地址" };
  if (!parseRemoteUrl(remoteUrl))
    return { error: "请填写 HTTPS 或 SSH 仓库地址，不要在地址中包含密码或令牌" };
  if (
    (localPath && !path.isAbsolute(localPath)) ||
    path.isAbsolute(subpath) ||
    subpath.split(/[\\/]/).includes("..")
  )
    return { error: "请填写绝对本地路径和有效相对子目录" };
  if (localPath)
    try {
      if (!fs.statSync(localPath).isDirectory()) throw new Error();
    } catch {
      return { error: "本地仓库路径不存在或不是目录" };
    }
  return {
    alias,
    localPath,
    subpath,
    remoteUrl,
    reviewEnabled: body.reviewEnabled === false ? 0 : 1,
    commitCompareBranch,
  };
}

export function parseSelectedRepositories(
  db: WorkbenchDatabase,
  selected:
    | Array<{
        repositoryId?: string;
        branch?: string;
        fromRef?: string;
        mode?: RepositoryMode;
        subpath?: string;
      }>
    | undefined,
) {
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    new Set(selected.map((row) => row.repositoryId)).size !== selected.length
  )
    return { error: "仓库选择无效或重复" };
  const repositories: Array<JsonObject> = [];
  for (const item of selected) {
    const repo = db
      .prepare(
        "SELECT id, alias, canonical_path AS path, remote_url AS remoteUrl FROM repositories WHERE id = ?",
      )
      .get(item.repositoryId ?? "") as JsonObject | undefined;
    const mode = item.mode ?? "worktree";
    const branch = (item.branch || (mode === "checkout" ? item.fromRef : "") || "").trim();
    const fromRef = (item.fromRef || "").trim();
    const subpath = (item.subpath || "").trim();
    if (
      !repo ||
      !validGitRef(branch) ||
      (fromRef && !validGitRef(fromRef)) ||
      !["worktree", "checkout"].includes(mode) ||
      subpath.split(/[\\/]/).includes("..") ||
      path.isAbsolute(subpath) ||
      path.win32.isAbsolute(subpath) ||
      subpath.includes("\0")
    )
      return { error: "请选择有效仓库、分支、From 和相对 Subpath" };
    const repoPath = String(repo.path || "");
    if (
      (!repoPath || isForeignAbsolutePath(repoPath) || !fs.existsSync(repoPath)) &&
      !String(repo.remoteUrl || "").trim()
    )
      return {
        error:
          "部分仓库在当前系统没有本地目录，也没有远程地址。请先在仓库管理中填写本机路径或远程地址",
      };
    repositories.push({ ...repo, repositoryId: item.repositoryId, branch, fromRef, mode, subpath });
  }
  return { repositories };
}
