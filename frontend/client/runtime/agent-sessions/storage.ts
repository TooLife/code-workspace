/**
 * 读本机 Agent 日志时的共用工具。标题只看文件开头，状态只看文件尾部，
 * 避免把整份历史会话读进内存。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 标题和 cwd 通常在文件开头，只读这一段。 */
export const PREFIX_BYTES = 65536;

/** 状态只看最新一轮，读文件尾部即可。 */
export const TAIL_BYTES = 262144;

export function clipTitle(value: string): string {
  const text = value
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, " ")
    .replace(/<\/?user_query>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "未命名会话";
  return text.length > 80 ? text.slice(0, 79) + "…" : text;
}

export function readPrefix(file: string, maxBytes = PREFIX_BYTES): string {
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

export function readTail(file: string, maxBytes = TAIL_BYTES): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

export function readTailRecords(file: string): Record<string, any>[] {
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
  } finally {
    fs.closeSync(fd);
  }
}

export function firstText(value: unknown, depth = 0): string {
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

export function isoTime(value: unknown, fallbackMs: number): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 1e11) return new Date(numeric).toISOString();
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function parseFirstRecord(file: string): unknown {
  const line = readPrefix(file)
    .split("\n")
    .find((item) => item.trim());
  if (!line) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function walkFiles(
  directory: string,
  include: (name: string) => boolean,
  depth: number,
): string[] {
  if (depth < 0 || !fs.existsSync(directory)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(target, include, depth - 1));
    else if (include(entry.name)) files.push(target);
  }
  return files;
}

/** 各工具在当前用户主目录下的默认数据位置，测试可传入别的 home。 */
export function agentStoragePaths(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = home === os.homedir() ? process.env : {},
) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const cursorUser =
    platform === "darwin"
      ? paths.join(home, "Library", "Application Support", "Cursor", "User")
      : platform === "win32"
        ? paths.join(env.APPDATA || paths.join(home, "AppData", "Roaming"), "Cursor", "User")
        : paths.join(env.XDG_CONFIG_HOME || paths.join(home, ".config"), "Cursor", "User");
  const claudeRoot = env.CLAUDE_CONFIG_DIR || paths.join(home, ".claude");
  const cursorRoot = paths.join(home, ".cursor");
  const antigravityRoot = env.ANTIGRAVITY_HOME || paths.join(home, ".gemini", "antigravity");
  const grokRoot = env.GROK_HOME || paths.join(home, ".grok");
  return {
    cursorUser,
    cursorPlans: paths.join(cursorRoot, "plans"),
    claudeProjects: paths.join(claudeRoot, "projects"),
    claudePlans: paths.join(claudeRoot, "plans"),
    codexSessions: paths.join(env.CODEX_HOME || paths.join(home, ".codex"), "sessions"),
    openCodeDatabase: paths.join(
      env.XDG_DATA_HOME || paths.join(home, ".local", "share"),
      "opencode",
      "opencode.db",
    ),
    antigravityRoot,
    antigravitySummariesDb: paths.join(antigravityRoot, "conversation_summaries.db"),
    antigravityBrainDir: paths.join(antigravityRoot, "brain"),
    grokSessions: paths.join(grokRoot, "sessions"),
  };
}
