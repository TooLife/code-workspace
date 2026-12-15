/**
 * Antigravity 的本地会话索引存在 `~/.gemini/antigravity/conversation_summaries.db`。
 * 这里只读查询顶层会话，并把 `workspace_uris` 中的 file:// URI 解析为本机目录后
 * 按当前 Workspace 范围过滤，不修改其数据库或进程状态。
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { sessionMatches } from "../matching.ts";
import { SqliteReader } from "../sqlite-reader.ts";
import { activeStatus } from "../status.ts";
import { agentStoragePaths, clipTitle } from "../storage.ts";
import { type AgentSessionRecord, type AgentSessionStatus, type SessionScope } from "../types.ts";

type SummaryRow = {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  workspace_uris: string | null;
  status: string | null;
  parent_conversation_id: string | null;
  not_fully_idle: number | boolean | null;
  killed: number | boolean | null;
  last_modified_time: string | number | null;
};

function parseAntigravityTime(value: string | number | null): { iso: string; ms: number } {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof value === "string" && value.trim()) {
    // SQLite Go/Python datetime like "2026-12-13 06:45:30.847769+00:00"
    const normalized = value.trim().replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
    const parsed = Date.parse(normalized);
    if (!Number.isNaN(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
  }
  const now = Date.now();
  return { iso: new Date(now).toISOString(), ms: now };
}

function extractWorkspacePaths(rawUris: string | null): string[] {
  if (!rawUris || !rawUris.trim()) return [];
  let entries: unknown[] = [];
  try {
    const parsed = JSON.parse(rawUris);
    if (Array.isArray(parsed)) entries = parsed;
    else if (typeof parsed === "string") entries = [parsed];
  } catch {
    entries = rawUris
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const paths: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const raw = entry.trim();
    if (raw.startsWith("file://")) {
      try {
        paths.push(fileURLToPath(raw));
      } catch {
        // Handle cross-platform Windows URI format on non-Windows hosts or vice versa
        const stripped = decodeURIComponent(raw.replace(/^file:\/\//i, ""));
        if (stripped) paths.push(stripped);
      }
    } else {
      paths.push(raw);
    }
  }
  return paths;
}

function mapAntigravityStatus(row: SummaryRow, updatedMs: number): AgentSessionStatus {
  if (row.killed === 1 || row.killed === true) return "interrupted";
  const raw = String(row.status || "").toUpperCase();
  if (raw.includes("WAIT")) return "waiting";
  if (raw.includes("ERROR") || raw.includes("FAIL")) return "failed";
  if (raw.includes("CANCEL") || raw.includes("ABORT") || raw.includes("INTERRUPT")) {
    return "interrupted";
  }
  if (raw.includes("RUNNING") || row.not_fully_idle === 1 || row.not_fully_idle === true) {
    return activeStatus(updatedMs);
  }
  if (raw.includes("IDLE") || raw.includes("DONE") || raw.includes("COMPLETE")) {
    return "completed";
  }
  return "unknown";
}

export function listAntigravitySessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const dbFile = agentStoragePaths(home).antigravitySummariesDb;
  if (!fs.existsSync(dbFile)) return [];
  try {
    const db = new SqliteReader(dbFile, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, workspace_uris, status,
                  parent_conversation_id, not_fully_idle, killed, last_modified_time
           FROM conversation_summaries`,
        )
        .all() as SummaryRow[];
      const sessions: AgentSessionRecord[] = [];
      for (const row of rows) {
        if (!row.conversation_id) continue;
        // Skip internal child subagent runs so top-level user conversations remain clear.
        if (row.parent_conversation_id && row.parent_conversation_id.trim()) continue;
        const candidatePaths = extractWorkspacePaths(row.workspace_uris);
        const matchedCwd = candidatePaths.find((candidate) => sessionMatches(candidate, scope));
        if (!matchedCwd) continue;
        const { iso, ms } = parseAntigravityTime(row.last_modified_time);
        sessions.push({
          id: row.conversation_id,
          tool: "antigravity",
          title: clipTitle(row.title || row.preview || ""),
          cwd: matchedCwd,
          updatedAt: iso,
          status: mapAntigravityStatus(row, ms),
        });
      }
      return sessions;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
