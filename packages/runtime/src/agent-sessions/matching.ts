import path from "node:path";
import { type AgentSessionRecord, type SessionScope } from "./types.ts";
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

export function sessionMatches(cwd: string, scope: SessionScope): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const target = path.resolve(cwd);
  if (sameOrInside(scope.containerDir, target)) return true;
  if (scope.workspaceFile && path.resolve(scope.workspaceFile) === target) return true;
  return scope.mountPaths.some((mount) => Boolean(mount) && sameOrInside(mount, target));
}

export function candidateDirectories(scope: SessionScope): string[] {
  const values = [scope.containerDir, ...scope.mountPaths].filter(
    (value) => value && path.isAbsolute(value),
  );
  return [...new Set(values.map((value) => path.resolve(value)))];
}

export function sameOrInside(root: string, target: string): boolean {
  if (!root || !path.isAbsolute(root)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function cursorSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).filter(Boolean).join("-").replace(/:/g, "-");
}

export function claudeSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).join("-").replace(/:/g, "-");
}
