import { openPlatformUri } from "../../../packages/runtime/src/platform.ts";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

export type AgentTool = "cursor" | "claude" | "codex" | "opencode";
export type AgentSessionStatus = "unknown" | "processing" | "completed" | "waiting" | "interrupted" | "failed";
export type AgentSessionRecord = { id: string; tool: AgentTool; title: string; cwd: string; updatedAt: string; status: AgentSessionStatus };
export type SessionScope = { containerDir: string; workspaceFile: string; mountPaths: string[] };

const PREFIX_BYTES = 65536;
const TAIL_BYTES = 262144;
const ACTIVITY_WINDOW_MS = 5 * 60 * 1000;
const SESSION_LIMIT = 40;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function agentSessionTarget(session: AgentSessionRecord): string | undefined {
  if (!SESSION_ID.test(session.id)) return undefined;
  if (session.tool === "cursor") return "cursor://anysphere.cursor-deeplink/agent?id=" + encodeURIComponent(session.id);
  if (session.tool === "claude") return CLAUDE_SESSION_ID.test(session.id) ? "claude://resume?session=" + encodeURIComponent(session.id) : undefined;
  if (session.tool === "codex") return "codex://threads/" + encodeURIComponent(session.id);
  if (session.tool === "opencode" && path.isAbsolute(session.cwd)) return "opencode://open-project?directory=" + encodeURIComponent(session.cwd);
  return undefined;
}

export function openAgentSession(target: string): Promise<void> {
  if (!/^(cursor|claude|codex|opencode):\/\//.test(target)) return Promise.reject(new Error("无法打开这个会话"));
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
  return dedupeSessions(sessions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, SESSION_LIMIT);
}

function dedupeSessions(sessions: AgentSessionRecord[]): AgentSessionRecord[] {
  const merged = new Map<string, AgentSessionRecord>();
  for (const session of sessions) {
    const key = session.tool + ":" + session.id;
    const current = merged.get(key);
    merged.set(key, current ? preferSession(current, session) : session);
  }
  return [...merged.values()];
}

function preferSession(current: AgentSessionRecord, next: AgentSessionRecord): AgentSessionRecord {
  const newer = current.updatedAt > next.updatedAt ? current : next;
  const currentRank = titleRank(current.title);
  const nextRank = titleRank(next.title);
  const titled = currentRank < nextRank || (currentRank === nextRank && current.title.length <= next.title.length) ? current : next;
  // Cursor's composer record carries its native status; transcripts have no lifecycle fields.
  const status = next.status !== "unknown" ? next.status : current.status;
  return { ...newer, title: titled.title, status };
}

function titleRank(title: string): number {
  if (!title || title === "未命名会话") return 3;
  if (title.startsWith("[Image]") || title.startsWith("\"") || title.startsWith("<") || title.length > 48) return 2;
  return 1;
}

export function sessionMatches(cwd: string, scope: SessionScope): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const target = path.resolve(cwd);
  if (sameOrInside(scope.containerDir, target)) return true;
  if (scope.workspaceFile && path.resolve(scope.workspaceFile) === target) return true;
  return scope.mountPaths.some((mount) => Boolean(mount) && sameOrInside(mount, target));
}

function candidateDirectories(scope: SessionScope): string[] {
  const values = [scope.containerDir, ...scope.mountPaths].filter((value) => value && path.isAbsolute(value));
  return [...new Set(values.map((value) => path.resolve(value)))];
}

function sameOrInside(root: string, target: string): boolean {
  if (!root || !path.isAbsolute(root)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function cursorSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).filter(Boolean).join("-").replace(/:/g,"-");
}

function claudeSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).join("-").replace(/:/g,"-");
}

function clipTitle(value: string): string {
  const text = value.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, " ").replace(/<\/?user_query>/gi, " ").replace(/\s+/g, " ").trim();
  if (!text) return "未命名会话";
  return text.length > 80 ? text.slice(0, 79) + "…" : text;
}

function readPrefix(file: string, maxBytes = PREFIX_BYTES): string {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const size = fs.readSync(fd, buffer, 0, maxBytes, 0);
    const text = buffer.subarray(0, size).toString("utf8");
    return size === maxBytes ? text.slice(0, text.lastIndexOf("\n")) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function readTailRecords(file: string): Record<string, any>[] {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString("utf8");
    const lines = text.split("\n");
    if (start > 0) lines.shift();
    const records: Record<string, any>[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === "object" && !Array.isArray(record)) records.push(record);
      } catch {
        // A partially written or corrupt record must not resurrect an earlier completed turn.
        records.length = 0;
      }
    }
    return records;
  } finally { fs.closeSync(fd); }
}

function activeStatus(updatedMs: number): AgentSessionStatus {
  const age = Date.now() - updatedMs;
  // Filesystem timestamps can have sub-millisecond precision beyond Date.now().
  return age >= -1000 && age <= ACTIVITY_WINDOW_MS ? "processing" : "unknown";
}

function transcriptStatus(file: string, tool: "claude" | "codex", updatedMs: number): AgentSessionStatus {
  let status: AgentSessionStatus = "unknown";
  let activeTurn: string | undefined;
  for (const record of readTailRecords(file)) {
    if (record.isSidechain) continue;
    const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    const activityTime = Number.isFinite(timestamp) ? timestamp : updatedMs;
    if (tool === "codex") {
      if (record.type !== "event_msg") continue;
      const type = record.payload?.type;
      const turn = typeof record.payload?.turn_id === "string" ? record.payload.turn_id : undefined;
      if (type === "task_started") {
        activeTurn = turn;
        status = activeStatus(activityTime);
        continue;
      }
      if (type === "user_message") {
        // Legacy user events may not carry a turn ID. A new prompt supersedes
        // the interrupted/completed turn while its task_started event is pending.
        if (turn) activeTurn = turn;
        else if (status === "interrupted" || status === "completed") activeTurn = undefined;
        status = activeStatus(activityTime);
        continue;
      }
      // Late events from an older turn must not end the resumed turn.
      if (activeTurn && turn && activeTurn !== turn) continue;
      if (type === "task_complete") status = "completed";
      else if (type === "turn_aborted") status = "interrupted";
      else if (["agent_message", "agent_reasoning", "exec_command_begin", "exec_command_end", "mcp_tool_call_begin", "mcp_tool_call_end", "item_started", "item_completed"].includes(type) && status !== "completed" && status !== "interrupted") status = activeStatus(activityTime);
    } else {
      if (record.type === "user") {
        const content = record.message?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";
        if (text.startsWith("[Request interrupted by user")) status = "interrupted";
        else status = activeStatus(activityTime);
      } else if (record.type === "assistant") {
        const stop = record.message?.stop_reason;
        if (record.isApiErrorMessage) status = "failed";
        else if (stop === "end_turn" || stop === "stop_sequence") status = "completed";
        else if (stop === "max_tokens" || stop === "refusal") status = "failed";
        else status = activeStatus(activityTime);
      } else if (record.type === "result") {
        status = record.is_error ? "failed" : record.subtype === "success" ? "completed" : "unknown";
      }
    }
  }
  return status;
}

function firstText(value: unknown, depth = 0): string {
  if (depth > 6 || value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstText(item, depth + 1);
      if (found.trim()) return found;
    }
    return "";
  }
  if (typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string" && record.text.trim()) return record.text;
  return firstText(record.message, depth + 1) || firstText(record.content, depth + 1);
}

function isoTime(value: unknown, fallbackMs: number): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 1e11) return new Date(numeric).toISOString();
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function listCursorTranscripts(home: string, directories: string[]): AgentSessionRecord[] {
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
      sessions.push({ id: entry.name.replace(/\.jsonl$/, ""), tool: "cursor", title: clipTitle(text), cwd: directory, updatedAt: new Date(stat.mtimeMs).toISOString(), status: "unknown" });
    }
  }
  return sessions;
}

function parseFirstRecord(file: string): unknown {
  const line = readPrefix(file).split("\n").find((item) => item.trim());
  if (!line) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}

function listCursorComposers(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = agentStoragePaths(home).cursorUser;
  const storage = path.join(root, "workspaceStorage");
  const databaseFile = path.join(root, "globalStorage", "state.vscdb");
  const workspaceIds = cursorWorkspaceIds(storage, scope);
  if (!workspaceIds.length || !fs.existsSync(databaseFile)) return [];
  try {
    const database = new Database(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const query = database.prepare("SELECT composerId, lastUpdatedAt, value FROM composerHeaders WHERE workspaceId = ? AND isSubagent = 0");
      return workspaceIds.flatMap((workspaceId) => (query.all(workspaceId) as Array<{ composerId: string; lastUpdatedAt: number | null; value: string }>).flatMap((row) => {
        const session = composerRecord(row, scope.containerDir);
        if (session) session.status = cursorStatus(database, row.composerId, row.value);
        return session ? [session] : [];
      }));
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
}

function cursorStatus(database: Database.Database, id: string, header: string): AgentSessionStatus {
  try {
    const metadata = JSON.parse(header);
    if (metadata.hasBlockingPendingActions === true) return "waiting";
    const row = database.prepare(`SELECT json_extract(value, '$.status') AS status,
      json_array_length(value, '$.generatingBubbleIds') AS generating,
      json_extract(value, '$.isContinuationInProgress') AS continuing,
      json_extract(value, '$.lastUpdatedAt') AS updated,
      json_extract(value, '$.fullConversationHeadersOnly') AS messages
      FROM cursorDiskKV WHERE key = ? AND json_valid(value)`).get("composerData:" + id) as { status: string | null; generating: number | null; continuing: number | null; updated: number | null; messages: string | null } | undefined;
    if (!row) return "unknown";
    if ((row.generating ?? 0) > 0 || row.continuing === 1 || row.status === "generating") return "processing";
    // Cursor persists the message index while an Agent is running, but the root status
    // can still describe the previous completed/aborted turn. Compare their timestamps.
    const messages = row.messages ? JSON.parse(row.messages) : [];
    if (Array.isArray(messages)) {
      const latest = [...messages].reverse().find((message) => message?.type === 1 || message?.type === 2);
      const started = typeof latest?.startedAtMs === "number" ? latest.startedAtMs : Date.parse(latest?.createdAt ?? "");
      if (Number.isFinite(started) && typeof row.updated === "number" && started > row.updated) {
        // Tool completion ends one message, not the whole Agent turn. Cursor's final
        // reply instead carries a turn duration, including replies without completedAtMs.
        if (latest.type === 2 && typeof latest.grouping?.turnDurationMs === "number") return "completed";
        const writer = database.prepare("SELECT json_extract(value, '$.writtenAtMs') AS updated FROM cursorDiskKV WHERE key = ? AND json_valid(value)")
          .get("composerRootWriterDiagnostic:" + id) as { updated: number | null } | undefined;
        return activeStatus(Math.max(started, typeof writer?.updated === "number" ? writer.updated : started));
      }
    }
    if (row.status === "completed") return "completed";
    if (row.status === "aborted") return "interrupted";
    return "unknown";
  } catch { return "unknown"; }
}

function cursorWorkspaceIds(storage: string, scope: SessionScope): string[] {
  if (!fs.existsSync(storage)) return [];
  const ids: string[] = [];
  for (const entry of fs.readdirSync(storage, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const descriptor = path.join(storage, entry.name, "workspace.json");
    if (!fs.existsSync(descriptor)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(descriptor, "utf8")) as { folder?: string; workspace?: string };
      const location = fileUriPath(parsed.workspace || "") || fileUriPath(parsed.folder || "");
      if (location && (location === path.resolve(scope.workspaceFile) || sessionMatches(location, scope))) ids.push(entry.name);
    } catch { /* skip unreadable workspace identity */ }
  }
  return ids;
}

function fileUriPath(value: string): string {
  if (!value.startsWith("file:")) return "";
  try { return fileURLToPath(value); } catch { return ""; }
}

function composerRecord(row: { composerId: string; lastUpdatedAt: number | null; value: string }, cwd: string): AgentSessionRecord | undefined {
  let title = "";
  let createdAt = 0;
  try {
    const parsed = JSON.parse(row.value) as { name?: string; subtitle?: string; createdAt?: number };
    title = parsed.name || parsed.subtitle || "";
    createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : 0;
  } catch { title = ""; }
  if (!row.lastUpdatedAt && !title.trim()) return undefined;
  return { id: row.composerId, tool: "cursor", title: clipTitle(title), cwd, updatedAt: isoTime(row.lastUpdatedAt || createdAt, 0), status: "unknown" };
}

function listClaudeSessions(home: string, directories: string[]): AgentSessionRecord[] {
  const sessions: AgentSessionRecord[] = [];
  for (const directory of directories) {
    const roots = [...new Set([claudeSlug(directory), path.resolve(directory).replace(/[^A-Za-z0-9]/g,"-")])].map(slug=>path.join(agentStoragePaths(home).claudeProjects,slug));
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

function claudeRecord(file: string, directory: string, name: string): AgentSessionRecord | undefined {
  const stat = fs.statSync(file);
  let cwd = directory;
  let title = "";
  let id = name.replace(/\.jsonl$/, "");
  for (const line of readPrefix(file).split("\n")) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (typeof parsed.cwd === "string") cwd = parsed.cwd;
    if (typeof parsed.sessionId === "string") id = parsed.sessionId;
    if (!title && (parsed.type === "user" || parsed.role === "user")) title = firstText(parsed.message ?? parsed);
    if (title && parsed.cwd) break;
  }
  return { id, tool: "claude", title: clipTitle(title), cwd, updatedAt: new Date(stat.mtimeMs).toISOString(), status: transcriptStatus(file, "claude", stat.mtimeMs) };
}

function listCodexSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = agentStoragePaths(home).codexSessions;
  if (!fs.existsSync(root)) return [];
  const sessions: AgentSessionRecord[] = [];
  for (const file of walkFiles(root, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), 4)) {
    const record = codexRecord(file, scope);
    if (record) sessions.push(record);
  }
  return sessions;
}

function codexRecord(file: string, scope: SessionScope): AgentSessionRecord | undefined {
  const prefix = readPrefix(file);
  const first = prefix.split("\n").find((line) => line.trim());
  if (!first) return undefined;
  let meta: { payload?: { cwd?: string; session_id?: string; id?: string; timestamp?: string; git?: { branch?: string } } };
  try { meta = JSON.parse(first); } catch { return undefined; }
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
      if (record.type === "event_msg" && payload?.type === "user_message") text = firstText(payload.message);
      else if (record.type === "response_item" && payload?.type === "message" && payload.role === "user") {
        const content = Array.isArray(payload.content) ? payload.content : [];
        text = content.map((item: unknown) => firstText(item)).find((value: string) => value.trim() && !/^(# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<skills_instructions>|<user_instructions>)/.test(value.trim())) || "";
      } else if (!payload) text = firstText(record); // Legacy log format.
      if (text.trim()) { title = text; break; }
    } catch { /* skip a partial record */ }
  }
  return { id: meta.payload?.session_id || meta.payload?.id || path.basename(file), tool: "codex", title: clipTitle(title), cwd, updatedAt: new Date(stat.mtimeMs).toISOString(), status: transcriptStatus(file, "codex", stat.mtimeMs) };
}

function listOpenCodeSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const databaseFile = agentStoragePaths(home).openCodeDatabase;
  if (!fs.existsSync(databaseFile)) return [];
  try {
    const database = new Database(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const rows = database.prepare("SELECT id, directory, title, time_updated FROM session").all() as Array<{ id: string; directory: string; title: string | null; time_updated: number | string | null }>;
      return rows.filter((row) => sessionMatches(row.directory || "", scope)).map((row) => ({
        id: row.id, tool: "opencode" as const, title: clipTitle(row.title || ""), cwd: row.directory, updatedAt: isoTime(row.time_updated, Date.now()), status: openCodeStatus(database, row.id),
      }));
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
}

function openCodeStatus(database: Database.Database, id: string): AgentSessionStatus {
  try {
    const row = database.prepare("SELECT data, time_updated FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1").get(id) as { data: string; time_updated: number } | undefined;
    if (!row) return "unknown";
    const message = JSON.parse(row.data);
    if (message.role !== "assistant" && message.role !== "user") return "unknown";
    if (message.error) return message.error.name === "MessageAbortedError" ? "interrupted" : "failed";
    if (message.role === "assistant" && message.time?.completed && message.finish && message.finish !== "tool-calls" && message.finish !== "unknown") {
      return message.finish === "length" || message.finish === "content-filter" ? "failed" : "completed";
    }
    return activeStatus(row.time_updated);
  } catch { return "unknown"; }
}

function walkFiles(directory: string, include: (name: string) => boolean, depth: number): string[] {
  if (depth < 0 || !fs.existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(target, include, depth - 1));
    else if (include(entry.name)) files.push(target);
  }
  return files;
}

export function agentStoragePaths(home:string,platform:NodeJS.Platform=process.platform,env:NodeJS.ProcessEnv=home===os.homedir()?process.env:{}) {
  const paths=platform==='win32'?path.win32:path.posix;
  const cursorUser=platform==='darwin'?paths.join(home,'Library','Application Support','Cursor','User'):platform==='win32'?paths.join(env.APPDATA||paths.join(home,'AppData','Roaming'),'Cursor','User'):paths.join(env.XDG_CONFIG_HOME||paths.join(home,'.config'),'Cursor','User');
  return {cursorUser,claudeProjects:paths.join(env.CLAUDE_CONFIG_DIR||paths.join(home,'.claude'),'projects'),codexSessions:paths.join(env.CODEX_HOME||paths.join(home,'.codex'),'sessions'),openCodeDatabase:paths.join(env.XDG_DATA_HOME||paths.join(home,'.local','share'),'opencode','opencode.db')};
}
