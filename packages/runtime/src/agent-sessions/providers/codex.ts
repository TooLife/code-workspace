/**
 * Codex 会话是按日期分目录的 rollout jsonl。第一条记录带 cwd，
 * 对不上当前 Workspace 的直接丢掉；标题跳过 App Server 写在提示前的说明。
 */
import fs from "node:fs";
import path from "node:path";
import { sessionMatches } from "../matching.ts";
import { transcriptStatus } from "../status.ts";
import {
  agentStoragePaths,
  clipTitle,
  firstText,
  PREFIX_BYTES,
  readPrefix,
  TAIL_BYTES,
  walkFiles,
} from "../storage.ts";
import { type AgentSessionRecord, type SessionScope } from "../types.ts";
export function listCodexSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = agentStoragePaths(home).codexSessions;
  if (!fs.existsSync(root)) return [];
  const sessions: AgentSessionRecord[] = [];
  for (const file of walkFiles(
    root,
    (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
    4,
  )) {
    const record = codexRecord(file, scope);
    if (record) sessions.push(record);
  }
  return sessions;
}

export function codexRecord(file: string, scope: SessionScope): AgentSessionRecord | undefined {
  const prefix = readPrefix(file);
  const first = prefix.split("\n").find((line) => line.trim());
  if (!first) return undefined;
  let meta: {
    payload?: {
      cwd?: string;
      session_id?: string;
      id?: string;
      timestamp?: string;
      git?: { branch?: string };
    };
  };
  try {
    meta = JSON.parse(first);
  } catch {
    return undefined;
  }
  const cwd = meta.payload?.cwd || "";
  if (!sessionMatches(cwd, scope)) return undefined;
  const stat = fs.statSync(file);
  let title = meta.payload?.git?.branch || "";
  // App Server logs may include large instruction records before the first prompt.
  const titlePrefix = stat.size > PREFIX_BYTES ? readPrefix(file, TAIL_BYTES) : prefix;
  for (const line of titlePrefix.split("\n").slice(1)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      const payload = record.payload;
      let text = "";
      if (record.type === "event_msg" && payload?.type === "user_message")
        text = firstText(payload.message);
      else if (
        record.type === "response_item" &&
        payload?.type === "message" &&
        payload.role === "user"
      ) {
        const content = Array.isArray(payload.content) ? payload.content : [];
        text =
          content
            .map((item: unknown) => firstText(item))
            .find(
              (value: string) =>
                value.trim() &&
                !/^(# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<skills_instructions>|<user_instructions>)/.test(
                  value.trim(),
                ),
            ) || "";
      } else if (!payload) text = firstText(record); // Legacy log format.
      if (text.trim()) {
        title = text;
        break;
      }
    } catch {
      /* skip a partial record */
    }
  }
  return {
    id: meta.payload?.session_id || meta.payload?.id || path.basename(file),
    tool: "codex",
    title: clipTitle(title),
    cwd,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    status: transcriptStatus(file, "codex", stat.mtimeMs),
  };
}
