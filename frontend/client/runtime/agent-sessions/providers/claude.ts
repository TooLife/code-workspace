/**
 * Claude Code 把每个项目目录编码成 slug，会话是该目录下的 jsonl。
 * 标题取文件开头的第一条用户消息，状态重放文件尾部。
 */
import fs from "node:fs";
import path from "node:path";
import { claudeSlug } from "../matching.ts";
import { transcriptStatus } from "../status.ts";
import { agentStoragePaths, clipTitle, firstText, readPrefix } from "../storage.ts";
import { type AgentSessionRecord } from "../types.ts";
export function listClaudeSessions(home: string, directories: string[]): AgentSessionRecord[] {
  const sessions: AgentSessionRecord[] = [];
  for (const directory of directories) {
    const roots = [
      ...new Set([claudeSlug(directory), path.resolve(directory).replace(/[^A-Za-z0-9]/g, "-")]),
    ].map((slug) => path.join(agentStoragePaths(home).claudeProjects, slug));
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const name of fs.readdirSync(root)) {
        if (!name.endsWith(".jsonl")) continue;
        const file = path.join(root, name);
        const record = claudeRecord(file, directory, name);
        if (record) sessions.push(record);
      }
    }
  }
  return sessions;
}

export function claudeRecord(
  file: string,
  directory: string,
  name: string,
): AgentSessionRecord | undefined {
  const stat = fs.statSync(file);
  let cwd = directory;
  let title = "";
  let id = name.replace(/\.jsonl$/, "");
  for (const line of readPrefix(file).split("\n")) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof parsed.cwd === "string") cwd = parsed.cwd;
    if (typeof parsed.sessionId === "string") id = parsed.sessionId;
    if (!title && (parsed.type === "user" || parsed.role === "user"))
      title = firstText(parsed.message ?? parsed);
    if (title && parsed.cwd) break;
  }
  return {
    id,
    tool: "claude",
    title: clipTitle(title),
    cwd,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    status: transcriptStatus(file, "claude", stat.mtimeMs),
  };
}
