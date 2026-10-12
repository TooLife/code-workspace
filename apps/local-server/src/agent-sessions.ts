import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type AgentTool = "cursor" | "claude" | "codex" | "opencode";
export type AgentSessionRecord = { id: string; tool: AgentTool; title: string; cwd: string; updatedAt: string };
export type SessionScope = { containerDir: string; workspaceFile: string; mountPaths: string[] };

const PREFIX_BYTES = 65536;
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
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", [target], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("打开 Agent 应用超时")); }, 20_000);
    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-2000); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error("无法打开 Agent 应用：" + (stderr.trim() || "退出码 " + code)));
    });
  });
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
  return { ...newer, title: titled.title };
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
  return path.resolve(directory).split(path.sep).filter(Boolean).join("-");
}

function claudeSlug(directory: string): string {
  return path.resolve(directory).split(path.sep).join("-");
}

function clipTitle(value: string): string {
  const text = value.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, " ").replace(/<\/?user_query>/gi, " ").replace(/\s+/g, " ").trim();
  if (!text) return "未命名会话";
  return text.length > 80 ? text.slice(0, 79) + "…" : text;
}

function readPrefix(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(PREFIX_BYTES);
    const size = fs.readSync(fd, buffer, 0, PREFIX_BYTES, 0);
    const text = buffer.subarray(0, size).toString("utf8");
    return size === PREFIX_BYTES ? text.slice(0, text.lastIndexOf("\n")) : text;
  } finally {
    fs.closeSync(fd);
  }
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
      sessions.push({ id: entry.name.replace(/\.jsonl$/, ""), tool: "cursor", title: clipTitle(text), cwd: directory, updatedAt: new Date(stat.mtimeMs).toISOString() });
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
  const storage = path.join(home, "Library", "Application Support", "Cursor", "User", "workspaceStorage");
  const databaseFile = path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  const workspaceIds = cursorWorkspaceIds(storage, scope);
  if (!workspaceIds.length || !fs.existsSync(databaseFile)) return [];
  try {
    const database = new Database(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const query = database.prepare("SELECT composerId, lastUpdatedAt, value FROM composerHeaders WHERE workspaceId = ? AND isSubagent = 0");
      return workspaceIds.flatMap((workspaceId) => (query.all(workspaceId) as Array<{ composerId: string; lastUpdatedAt: number | null; value: string }>).flatMap((row) => {
        const session = composerRecord(row, scope.containerDir);
        return session ? [session] : [];
      }));
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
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
  try { return decodeURIComponent(new URL(value).pathname); } catch { return ""; }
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
  return { id: row.composerId, tool: "cursor", title: clipTitle(title), cwd, updatedAt: isoTime(row.lastUpdatedAt || createdAt, 0) };
}

function listClaudeSessions(home: string, directories: string[]): AgentSessionRecord[] {
  const sessions: AgentSessionRecord[] = [];
  for (const directory of directories) {
    const root = path.join(home, ".claude", "projects", claudeSlug(directory));
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(root, name);
      const record = claudeRecord(file, directory, name);
      if (record) sessions.push(record);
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
  return { id, tool: "claude", title: clipTitle(title), cwd, updatedAt: new Date(stat.mtimeMs).toISOString() };
}

function listCodexSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const root = path.join(home, ".codex", "sessions");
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
  for (const line of prefix.split("\n").slice(1)) {
    if (!line.trim()) continue;
    try {
      const text = firstText(JSON.parse(line));
      if (text.trim()) { title = text; break; }
    } catch { /* skip a partial record */ }
  }
  return { id: meta.payload?.session_id || meta.payload?.id || path.basename(file), tool: "codex", title: clipTitle(title), cwd, updatedAt: isoTime(meta.payload?.timestamp, stat.mtimeMs) };
}

function listOpenCodeSessions(home: string, scope: SessionScope): AgentSessionRecord[] {
  const databaseFile = path.join(home, ".local", "share", "opencode", "opencode.db");
  if (!fs.existsSync(databaseFile)) return [];
  try {
    const database = new Database(databaseFile, { readonly: true, fileMustExist: true });
    try {
      const rows = database.prepare("SELECT id, directory, title, time_updated FROM session").all() as Array<{ id: string; directory: string; title: string | null; time_updated: number | string | null }>;
      return rows.filter((row) => sessionMatches(row.directory || "", scope)).map((row) => ({
        id: row.id, tool: "opencode" as const, title: clipTitle(row.title || ""), cwd: row.directory, updatedAt: isoTime(row.time_updated, Date.now()),
      }));
    } finally {
      database.close();
    }
  } catch {
    return [];
  }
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
