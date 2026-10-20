import path from "node:path";
import { openPlatformUri } from "../../../../../packages/runtime/src/platform/uri.ts";
import { candidateDirectories, dedupeSessions, SESSION_LIMIT } from "./matching.ts";
import { listClaudeSessions } from "./providers/claude.ts";
import { listCodexSessions } from "./providers/codex.ts";
import { listCursorComposers, listCursorTranscripts } from "./providers/cursor.ts";
import { listOpenCodeSessions } from "./providers/opencode.ts";
import { type AgentSessionRecord, type SessionScope } from "./types.ts";
export const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function agentSessionTarget(session: AgentSessionRecord): string | undefined {
  if (!SESSION_ID.test(session.id)) return undefined;
  if (session.tool === "cursor")
    return "cursor://anysphere.cursor-deeplink/agent?id=" + encodeURIComponent(session.id);
  if (session.tool === "claude")
    return CLAUDE_SESSION_ID.test(session.id)
      ? "claude://resume?session=" + encodeURIComponent(session.id)
      : undefined;
  if (session.tool === "codex") return "codex://threads/" + encodeURIComponent(session.id);
  if (session.tool === "opencode" && path.isAbsolute(session.cwd))
    return "opencode://open-project?directory=" + encodeURIComponent(session.cwd);
  return undefined;
}

export function openAgentSession(target: string): Promise<void> {
  if (!/^(cursor|claude|codex|opencode):\/\//.test(target))
    return Promise.reject(new Error("无法打开这个会话"));
  return openPlatformUri(target);
}

export function listAgentSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const directories = candidateDirectories(scope);
  const sessions = [
    ...listCursorTranscripts(home, directories),
    ...listCursorComposers(home, scope),
    ...listClaudeSessions(home, directories),
    ...listCodexSessions(home, scope),
    ...listOpenCodeSessions(home, scope),
  ];
  return dedupeSessions(sessions)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, SESSION_LIMIT);
}

export type { AgentSessionRecord, AgentSessionStatus, AgentTool } from "./types.ts";

export { agentStoragePaths } from "./storage.ts";
