/**
 * 会话和 Workspace 的归属、去重。同一条会话可能同时出现在转录文件和数据库里，
 * 合并时保留更具体的标题和已经识别出的状态。
 */
import path from "node:path";
import { type AgentSessionRecord, type SessionScope } from "./types.ts";

/** 页面只展示最近更新的这些条，避免把历史会话全部铺开。 */
export const SESSION_LIMIT = 40;

export function dedupeSessions(sessions: AgentSessionRecord[]): AgentSessionRecord[] {
  const merged = new Map<string, AgentSessionRecord>();
  for (const session of sessions) {
    const key = session.tool + ":" + session.id;
    const current = merged.get(key);
    merged.set(key, current ? preferSession(current, session) : session);
  }
  return [...merged.values()];
}

/** 同一 id 的两条记录：时间取较新的，标题取更像用户原话的，状态取已经识别出来的。 */
export function preferSession(
  current: AgentSessionRecord,
  next: AgentSessionRecord,
): AgentSessionRecord {
  const newer = current.updatedAt > next.updatedAt ? current : next;
  const currentRank = titleRank(current.title);
  const nextRank = titleRank(next.title);
  const titled =
    currentRank < nextRank ||
    (currentRank === nextRank && current.title.length <= next.title.length)
      ? current
      : next;
  // Cursor's composer record carries its native status; transcripts have no lifecycle fields.
  const status = next.status !== "unknown" ? next.status : current.status;
  return { ...newer, title: titled.title, status };
}

/** 数字越小越适合当标题：用户原话优先，标签、引用和过长文本靠后。 */
export function titleRank(title: string): number {
  if (!title || title === "未命名会话") return 3;
  if (
    title.startsWith("[Image]") ||
    title.startsWith('"') ||
    title.startsWith("<") ||
    title.length > 48
  )
    return 2;
  return 1;
}

function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 会话 cwd 必须落在副本目录、工作区文件或某个挂载路径内，主仓库里的会话不算。 */
export function sessionMatches(cwd: string, scope: SessionScope): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const target = normalizePath(cwd);
  if (sameOrInside(scope.containerDir, target)) return true;
  if (scope.workspaceFile && normalizePath(scope.workspaceFile) === target) return true;
  return scope.mountPaths.some((mount) => Boolean(mount) && sameOrInside(mount, target));
}

export function candidateDirectories(scope: SessionScope): string[] {
  const values = [scope.containerDir, ...scope.mountPaths].filter(
    (value) => value && path.isAbsolute(value),
  );
  return [...new Set(values.map((value) => path.resolve(value)))];
}

/** target 等于 root，或是 root 里面的路径。不能用字符串前缀，避免 /a 匹配 /ab。 */
export function sameOrInside(root: string, target: string): boolean {
  if (!root || !path.isAbsolute(root)) return false;
  const relative = path.relative(normalizePath(root), normalizePath(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

/** Cursor 用去掉盘符冒号后的路径段拼项目目录名。 */
export function cursorSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).filter(Boolean).join("-").replace(/:/g, "-");
}

/** Claude 保留路径开头的分隔符，再把分隔符和盘符冒号换成连字符。 */
export function claudeSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).join("-").replace(/:/g, "-");
}
