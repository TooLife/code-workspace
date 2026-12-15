/**
 * Grok Build / Grok CLI 会话保存在 `~/.grok/sessions/<encoded-cwd>/<session-id>/`。
 * 每个会话目录含 `summary.json`（标题、cwd、更新时间）、`chat_history.jsonl` 与 `updates.jsonl`。
 * 这里只读扫描落在当前 Workspace 内的会话目录，不触碰锁文件或写数据。
 */
import fs from "node:fs";
import path from "node:path";
import { sessionMatches } from "../matching.ts";
import { activeStatus } from "../status.ts";
import {
  agentStoragePaths,
  clipTitle,
  firstText,
  isoTime,
  readPrefix,
  readTailRecords,
} from "../storage.ts";
import { type AgentSessionRecord, type AgentSessionStatus, type SessionScope } from "../types.ts";

type GrokSummaryJson = {
  info?: { id?: string; cwd?: string };
  session_summary?: string;
  created_at?: string;
  updated_at?: string;
  last_active_at?: string;
};

export function extractGrokUserQuery(raw: string): string {
  const match = raw.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (match && match[1]?.trim()) return match[1].trim();
  const stripped = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ").trim();
  return stripped;
}

function firstUserTitleFromHistory(historyFile: string): string {
  if (!fs.existsSync(historyFile)) return "";
  try {
    const prefix = readPrefix(historyFile);
    for (const line of prefix.split("\n")) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.type === "user" || parsed.role === "user") {
        const text = extractGrokUserQuery(firstText(parsed.content ?? parsed.message ?? parsed));
        if (text) return text;
      }
    }
  } catch {
    // ignore unreadable history
  }
  return "";
}

function grokSessionStatus(sessionDir: string, fallbackMtimeMs: number): AgentSessionStatus {
  const updatesFile = path.join(sessionDir, "updates.jsonl");
  if (fs.existsSync(updatesFile)) {
    try {
      const records = readTailRecords(updatesFile);
      let status: AgentSessionStatus = "unknown";
      let lastActivityMs = fallbackMtimeMs;
      for (const rec of records) {
        const ts = typeof rec.timestamp === "number" ? rec.timestamp * 1000 : fallbackMtimeMs;
        lastActivityMs = ts;
        const update = (rec.params as { update?: Record<string, unknown> } | undefined)?.update;
        const kind = String(update?.sessionUpdate || "");
        if (kind === "turn_completed") {
          const reason = String(update?.stop_reason || "").toLowerCase();
          if (
            reason.includes("cancel") ||
            reason.includes("abort") ||
            reason.includes("interrupt")
          ) {
            status = "interrupted";
          } else if (reason.includes("error") || reason.includes("fail")) {
            status = "failed";
          } else {
            status = "completed";
          }
        } else if (kind === "hook_execution") {
          const eventName = String(update?.event_name || "").toLowerCase();
          if (eventName === "stop" || eventName === "session_end") {
            if (status === "unknown" || status === "processing") status = "completed";
          } else if (eventName === "user_prompt_submit") {
            status = "processing";
          }
        } else if (
          kind === "user_message_chunk" ||
          kind === "agent_thought_chunk" ||
          kind === "agent_message_chunk" ||
          kind === "tool_call"
        ) {
          status = "processing";
        }
      }
      if (status === "processing") {
        return activeStatus(lastActivityMs);
      }
      if (status !== "unknown") return status;
    } catch {
      // fall through to chat_history check
    }
  }

  const historyFile = path.join(sessionDir, "chat_history.jsonl");
  if (fs.existsSync(historyFile)) {
    try {
      const records = readTailRecords(historyFile);
      const last = records[records.length - 1];
      if (last?.type === "assistant" || last?.role === "assistant") return "completed";
      if (last?.type === "user" || last?.role === "user") return activeStatus(fallbackMtimeMs);
    } catch {
      // ignore
    }
  }
  return "unknown";
}

function decodeEncodedDirName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return "";
  }
}

export function listGrokSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = agentStoragePaths(home).grokSessions;
  if (!fs.existsSync(root)) return [];
  const sessions: AgentSessionRecord[] = [];
  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const projectEntry of projectDirs) {
    if (!projectEntry.isDirectory()) continue;
    const projectPath = path.join(root, projectEntry.name);
    const decodedCwd = decodeEncodedDirName(projectEntry.name);
    // Quick prune when directory name decodes to an unrelated absolute path
    if (decodedCwd && path.isAbsolute(decodedCwd) && !sessionMatches(decodedCwd, scope)) {
      continue;
    }

    let sessionDirs: fs.Dirent[];
    try {
      sessionDirs = fs.readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const sessionEntry of sessionDirs) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDir = path.join(projectPath, sessionEntry.name);
      const summaryFile = path.join(sessionDir, "summary.json");
      const historyFile = path.join(sessionDir, "chat_history.jsonl");
      if (!fs.existsSync(summaryFile) && !fs.existsSync(historyFile)) continue;

      let summary: GrokSummaryJson = {};
      let mtimeMs = Date.now();
      try {
        if (fs.existsSync(summaryFile)) {
          summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")) as GrokSummaryJson;
          mtimeMs = fs.statSync(summaryFile).mtimeMs;
        } else {
          mtimeMs = fs.statSync(historyFile).mtimeMs;
        }
      } catch {
        continue;
      }

      const cwd = summary.info?.cwd || decodedCwd;
      if (!sessionMatches(cwd, scope)) continue;

      const id = summary.info?.id || sessionEntry.name;
      const titleSource = summary.session_summary?.trim() || firstUserTitleFromHistory(historyFile);
      sessions.push({
        id,
        tool: "grok",
        title: clipTitle(titleSource),
        cwd,
        updatedAt: isoTime(summary.updated_at || summary.last_active_at, mtimeMs),
        status: grokSessionStatus(sessionDir, mtimeMs),
      });
    }
  }
  return sessions;
}
