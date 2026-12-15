/**
 * Agent 会话的对外入口。各 provider 只负责读本机日志，这里负责汇总、去重，
 * 以及把会话 id 转成各工具能恢复的链接或启动指令。
 */
import fs from "node:fs";
import path from "node:path";
import { openPlatformUri } from "../platform/uri.ts";
import { launchIde } from "../tools/launch.ts";
import { candidateDirectories, dedupeSessions, SESSION_LIMIT } from "./matching.ts";
import { listAntigravitySessions } from "./providers/antigravity.ts";
import { listClaudeSessions } from "./providers/claude.ts";
import { listCodexSessions } from "./providers/codex.ts";
import { listCursorComposers, listCursorTranscripts } from "./providers/cursor.ts";
import { listGrokSessions } from "./providers/grok.ts";
import { listOpenCodeSessions } from "./providers/opencode.ts";
import { type AgentSessionRecord, type SessionScope } from "./types.ts";
/** 打开链接前校验 id，避免把路径或查询串拼进自定义协议。 */
export const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Claude 恢复链接只接受它自己的会话 UUID，文件名里的其它 id 不能打开。 */
export const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 各工具的恢复协议。OpenCode 与 Antigravity 按工作目录打开，Grok 通过终端 `--resume` 恢复。 */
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
  if (session.tool === "antigravity" && path.isAbsolute(session.cwd))
    return (
      "antigravity://open?directory=" +
      encodeURIComponent(session.cwd) +
      "&conversation=" +
      encodeURIComponent(session.id)
    );
  if (session.tool === "grok" && path.isAbsolute(session.cwd))
    return (
      "grok://resume?session=" +
      encodeURIComponent(session.id) +
      "&cwd=" +
      encodeURIComponent(session.cwd)
    );
  return undefined;
}

export async function openAgentSession(
  target: string,
  options?: { grokCliCommand?: string },
): Promise<void> {
  if (target.startsWith("antigravity://open?")) {
    const parsed = new URL(target);
    const directory = parsed.searchParams.get("directory") || "";
    if (!directory || !path.isAbsolute(directory) || !fs.existsSync(directory)) {
      throw new Error("Antigravity 会话对应的本机目录不存在");
    }
    return launchIde(directory, "antigravity", "", "directory");
  }
  if (target.startsWith("grok://resume?")) {
    const parsed = new URL(target);
    const sessionId = parsed.searchParams.get("session") || "";
    const cwd = parsed.searchParams.get("cwd") || "";
    if (!SESSION_ID.test(sessionId)) {
      throw new Error("无效的 Grok 会话 ID");
    }
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) {
      throw new Error("Grok 会话对应的本机目录不存在");
    }
    return launchIde(cwd, "grok-cli", options?.grokCliCommand || "", "directory", {
      extraArgs: ["--resume", sessionId],
    });
  }
  if (!/^(cursor|claude|codex|opencode):\/\//.test(target))
    return Promise.reject(new Error("无法打开这个会话"));
  return openPlatformUri(target);
}

/**
 * 读取浏览器所在电脑上的 Cursor、Claude、Codex、OpenCode、Antigravity 与 Grok 会话。
 * 只保留 cwd 落在当前 Workspace 副本或挂载目录里的记录。
 */
export function listAgentSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const directories = candidateDirectories(scope);
  const sessions = [
    ...listCursorTranscripts(home, directories),
    ...listCursorComposers(home, scope),
    ...listClaudeSessions(home, directories),
    ...listCodexSessions(home, scope),
    ...listOpenCodeSessions(home, scope),
    ...listAntigravitySessions(home, scope),
    ...listGrokSessions(home, scope),
  ];
  return dedupeSessions(sessions)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, SESSION_LIMIT);
}

export type { AgentSessionRecord, AgentSessionStatus, AgentTool } from "./types.ts";

export { agentStoragePaths } from "./storage.ts";
