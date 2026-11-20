/**
 * Cursor 有两份来源，后面会按会话 id 合并：
 * 转录文件在 ~/.cursor/projects，只有标题和更新时间；
 * state.vscdb 里的 composer 带原生状态，优先采用。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cursorSlug, sessionMatches } from "../matching.ts";
import { SqliteReader } from "../sqlite-reader.ts";
import { activeStatus } from "../status.ts";
import { agentStoragePaths, clipTitle, firstText, isoTime, parseFirstRecord } from "../storage.ts";
import { type AgentSessionRecord, type AgentSessionStatus, type SessionScope } from "../types.ts";
/** 按项目目录的 slug 找转录。转录没有生命周期字段，状态留给 composer 记录补上。 */
export function listCursorTranscripts(home: string, directories: string[]): AgentSessionRecord[] {
  const sessions: AgentSessionRecord[] = [];
  for (const directory of directories) {
    const root = path.join(home, ".cursor", "projects", cursorSlug(directory), "agent-transcripts");
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const file = entry.isDirectory()
        ? path.join(root, entry.name, entry.name + ".jsonl")
        : path.join(root, entry.name);
      if (!file.endsWith(".jsonl") || !fs.existsSync(file)) continue;
      const stat = fs.statSync(file);
      const text = firstText(parseFirstRecord(file));
      sessions.push({
        id: entry.name.replace(/\.jsonl$/, ""),
        tool: "cursor",
        title: clipTitle(text),
        cwd: directory,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        status: "unknown",
      });
    }
  }
  return sessions;
}

/** 只读 Cursor 自己的 state.vscdb，按工作区目录对上当前 Workspace 后再取 composer。 */
export function listCursorComposers(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = agentStoragePaths(home).cursorUser;
  const storage = path.join(root, "workspaceStorage");
  const databaseFile = path.join(root, "globalStorage", "state.vscdb");
  const workspaceIds = cursorWorkspaceIds(storage, scope);
  if (!workspaceIds.length || !fs.existsSync(databaseFile)) return [];
  try {
    const database = new SqliteReader(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const query = database.prepare(
        "SELECT composerId, lastUpdatedAt, value FROM composerHeaders WHERE workspaceId = ? AND isSubagent = 0",
      );
      return workspaceIds.flatMap((workspaceId) =>
        (
          query.all(workspaceId) as Array<{
            composerId: string;
            lastUpdatedAt: number | null;
            value: string;
          }>
        ).flatMap((row) => {
          const session = composerRecord(row, scope.containerDir);
          if (session) session.status = cursorStatus(database, row.composerId, row.value);
          return session ? [session] : [];
        }),
      );
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
}

export function cursorStatus(
  database: SqliteReader,
  id: string,
  header: string,
): AgentSessionStatus {
  try {
    const metadata = JSON.parse(header);
    if (metadata.hasBlockingPendingActions === true) return "waiting";
    const row = database
      .prepare(
        `SELECT json_extract(value, '$.status') AS status,
      json_array_length(value, '$.generatingBubbleIds') AS generating,
      json_extract(value, '$.isContinuationInProgress') AS continuing,
      json_extract(value, '$.lastUpdatedAt') AS updated,
      json_extract(value, '$.fullConversationHeadersOnly') AS messages
      FROM cursorDiskKV WHERE key = ? AND json_valid(value)`,
      )
      .get("composerData:" + id) as
      | {
          status: string | null;
          generating: number | null;
          continuing: number | null;
          updated: number | null;
          messages: string | null;
        }
      | undefined;
    if (!row) return "unknown";
    if ((row.generating ?? 0) > 0 || row.continuing === 1 || row.status === "generating")
      return "processing";
    // Cursor persists the message index while an Agent is running, but the root status
    // can still describe the previous completed/aborted turn. Compare their timestamps.
    const messages = row.messages ? JSON.parse(row.messages) : [];
    if (Array.isArray(messages)) {
      const latest = [...messages]
        .reverse()
        .find((message) => message?.type === 1 || message?.type === 2);
      const started =
        typeof latest?.startedAtMs === "number"
          ? latest.startedAtMs
          : Date.parse(latest?.createdAt ?? "");
      if (Number.isFinite(started) && typeof row.updated === "number" && started > row.updated) {
        // Tool completion ends one message, not the whole Agent turn. Cursor's final
        // reply instead carries a turn duration, including replies without completedAtMs.
        if (latest.type === 2 && typeof latest.grouping?.turnDurationMs === "number")
          return "completed";
        const writer = database
          .prepare(
            "SELECT json_extract(value, '$.writtenAtMs') AS updated FROM cursorDiskKV WHERE key = ? AND json_valid(value)",
          )
          .get("composerRootWriterDiagnostic:" + id) as { updated: number | null } | undefined;
        return activeStatus(
          Math.max(started, typeof writer?.updated === "number" ? writer.updated : started),
        );
      }
    }
    if (row.status === "completed") return "completed";
    if (row.status === "aborted") return "interrupted";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** workspace.json 里的 file URI 对上副本或挂载目录时，这个 storage id 才属于当前 Workspace。 */
export function cursorWorkspaceIds(storage: string, scope: SessionScope): string[] {
  if (!fs.existsSync(storage)) return [];
  const ids: string[] = [];
  for (const entry of fs.readdirSync(storage, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const descriptor = path.join(storage, entry.name, "workspace.json");
    if (!fs.existsSync(descriptor)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(descriptor, "utf8")) as {
        folder?: string;
        workspace?: string;
      };
      const location = fileUriPath(parsed.workspace || "") || fileUriPath(parsed.folder || "");
      if (
        location &&
        (location === path.resolve(scope.workspaceFile) || sessionMatches(location, scope))
      )
        ids.push(entry.name);
    } catch {
      /* skip unreadable workspace identity */
    }
  }
  return ids;
}

export function fileUriPath(value: string): string {
  if (!value.startsWith("file:")) return "";
  try {
    return fileURLToPath(value);
  } catch {
    return "";
  }
}

export function composerRecord(
  row: { composerId: string; lastUpdatedAt: number | null; value: string },
  cwd: string,
): AgentSessionRecord | undefined {
  let title = "";
  let createdAt = 0;
  try {
    const parsed = JSON.parse(row.value) as {
      name?: string;
      subtitle?: string;
      createdAt?: number;
    };
    title = parsed.name || parsed.subtitle || "";
    createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : 0;
  } catch {
    title = "";
  }
  if (!row.lastUpdatedAt && !title.trim()) return undefined;
  return {
    id: row.composerId,
    tool: "cursor",
    title: clipTitle(title),
    cwd,
    updatedAt: isoTime(row.lastUpdatedAt || createdAt, 0),
    status: "unknown",
  };
}
