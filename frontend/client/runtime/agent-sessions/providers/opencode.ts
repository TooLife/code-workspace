/**
 * OpenCode 的会话在它自己的 SQLite 里。只读 session 和最新一条 message，
 * 用目录是否落在 Workspace 里过滤，不改它的库。
 */
import fs from "node:fs";
import { sessionMatches } from "../matching.ts";
import { SqliteReader } from "../sqlite-reader.ts";
import { activeStatus } from "../status.ts";
import { agentStoragePaths, clipTitle, isoTime } from "../storage.ts";
import { type AgentSessionRecord, type AgentSessionStatus, type SessionScope } from "../types.ts";
export function listOpenCodeSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const databaseFile = agentStoragePaths(home).openCodeDatabase;
  if (!fs.existsSync(databaseFile)) return [];
  try {
    const database = new SqliteReader(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const rows = database
        .prepare("SELECT id, directory, title, time_updated FROM session")
        .all() as Array<{
        id: string;
        directory: string;
        title: string | null;
        time_updated: number | string | null;
      }>;
      return rows
        .filter((row) => sessionMatches(row.directory || "", scope))
        .map((row) => ({
          id: row.id,
          tool: "opencode" as const,
          title: clipTitle(row.title || ""),
          cwd: row.directory,
          updatedAt: isoTime(row.time_updated, Date.now()),
          status: openCodeStatus(database, row.id),
        }));
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
}

/** 最新一条消息决定状态：工具调用未结束仍算处理中，主动中止和报错分开。 */
export function openCodeStatus(database: SqliteReader, id: string): AgentSessionStatus {
  try {
    const row = database
      .prepare(
        "SELECT data, time_updated FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1",
      )
      .get(id) as { data: string; time_updated: number } | undefined;
    if (!row) return "unknown";
    const message = JSON.parse(row.data);
    if (message.role !== "assistant" && message.role !== "user") return "unknown";
    if (message.error)
      return message.error.name === "MessageAbortedError" ? "interrupted" : "failed";
    if (
      message.role === "assistant" &&
      message.time?.completed &&
      message.finish &&
      message.finish !== "tool-calls" &&
      message.finish !== "unknown"
    ) {
      return message.finish === "length" || message.finish === "content-filter"
        ? "failed"
        : "completed";
    }
    return activeStatus(row.time_updated);
  } catch {
    return "unknown";
  }
}
