import fs from "node:fs";
import path from "node:path";
import { candidateDirectories, claudeSlug, cursorSlug, sessionMatches } from "./matching.ts";
import { extractGrokUserQuery } from "./providers/grok.ts";
import { listAgentSessions } from "./service.ts";
import { SqliteReader } from "./sqlite-reader.ts";
import { agentStoragePaths, firstText, readTail, walkFiles } from "./storage.ts";
import type { AgentSessionRecord, AgentSessionStatus, AgentTool, SessionScope } from "./types.ts";

export type AgentSessionDigest = {
  id: string;
  tool: AgentTool;
  title: string;
  cwd: string;
  updatedAt: string;
  status: AgentSessionStatus;
  recentUserRequests: string[];
  latestAssistantSummary: string;
  touchedFiles: string[];
  pendingOrBlocked: string;
  turnCount: number;
};

const DIGEST_TAIL_BYTES = 96 * 1024;
const MAX_SNIPPET = 280;
const MAX_ASSISTANT_SUMMARY = 600;
const MAX_TOUCHED_FILES = 15;

function cleanText(raw: string, maxLen = MAX_SNIPPET): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxLen ? compact.slice(0, maxLen) + "…" : compact;
}

function pushUnique(list: string[], value: string, max: number) {
  const trimmed = value.trim();
  if (!trimmed || list.includes(trimmed)) return;
  if (list.length < max) list.push(trimmed);
}

function extractFilePathFromInput(input: unknown, cwd: string): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  const raw =
    (typeof rec.file_path === "string" && rec.file_path) ||
    (typeof rec.path === "string" && rec.path) ||
    (typeof rec.Path === "string" && rec.Path) ||
    (typeof rec.target_file === "string" && rec.target_file) ||
    (typeof rec.TargetFile === "string" && rec.TargetFile) ||
    (typeof rec.filename === "string" && rec.filename) ||
    "";
  if (!raw.trim()) return "";
  const trimmed = raw.trim();
  if (cwd && path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replaceAll("\\", "/");
    }
  }
  return trimmed.replaceAll("\\", "/");
}

function extractClaudeDigest(
  home: string,
  directories: string[],
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const candidates: string[] = [];
  for (const dir of directories) {
    const slugs = [...new Set([claudeSlug(dir), path.resolve(dir).replace(/[^A-Za-z0-9]/g, "-")])];
    for (const slug of slugs) {
      const root = path.join(agentStoragePaths(home).claudeProjects, slug);
      if (!fs.existsSync(root)) continue;
      const direct = path.join(root, `${session.id}.jsonl`);
      if (fs.existsSync(direct)) candidates.push(direct);
      else {
        for (const name of fs.readdirSync(root)) {
          if (name.endsWith(".jsonl")) candidates.push(path.join(root, name));
        }
      }
    }
  }

  let matchedFile = "";
  for (const file of candidates) {
    if (path.basename(file, ".jsonl") === session.id) {
      matchedFile = file;
      break;
    }
    try {
      const head = fs.readFileSync(file, "utf8").slice(0, 4096);
      if (head.includes(session.id)) {
        matchedFile = file;
        break;
      }
    } catch {
      // skip unreadable file
    }
  }
  if (!matchedFile) return {};

  const tail = readTail(matchedFile, DIGEST_TAIL_BYTES);
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  let pendingOrBlocked = "";
  let turnCount = 0;

  for (const line of tail.split("\n")) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const role =
      parsed.type === "user" || parsed.role === "user"
        ? "user"
        : parsed.type === "assistant" || parsed.role === "assistant"
          ? "assistant"
          : "";
    if (role === "user") {
      const text = cleanText(firstText(parsed.message ?? parsed));
      if (text && !text.startsWith("[tool_result")) {
        turnCount += 1;
        recentUsers.push(text);
      }
    } else if (role === "assistant") {
      const msg = (parsed.message ?? parsed) as Record<string, unknown>;
      const content = msg.content;
      if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            textParts.push(b.text.trim());
          } else if (b.type === "tool_use") {
            const file = extractFilePathFromInput(b.input, session.cwd);
            if (file) pushUnique(touchedFiles, file, MAX_TOUCHED_FILES);
          }
        }
        if (textParts.length) {
          latestAssistant = cleanText(textParts.join(" "), MAX_ASSISTANT_SUMMARY);
        }
      } else {
        const text = cleanText(firstText(msg), MAX_ASSISTANT_SUMMARY);
        if (text) latestAssistant = text;
      }
      if (msg.stop_reason === "max_tokens") {
        pendingOrBlocked = "上一轮回复触达输出上限";
      }
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      pendingOrBlocked = cleanText(parsed.error, 180);
    }
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    pendingOrBlocked,
    turnCount,
  };
}

function extractCodexDigest(
  home: string,
  scope: SessionScope,
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const root = agentStoragePaths(home).codexSessions;
  if (!fs.existsSync(root)) return {};
  let matchedFile = "";
  for (const file of walkFiles(
    root,
    (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
    4,
  )) {
    if (path.basename(file).includes(session.id)) {
      matchedFile = file;
      break;
    }
    try {
      const firstLine = fs.readFileSync(file, "utf8").split("\n", 1)[0] || "";
      const meta = JSON.parse(firstLine) as {
        payload?: { id?: string; session_id?: string; cwd?: string };
      };
      const sid = meta.payload?.session_id || meta.payload?.id || path.basename(file);
      if (sid === session.id && sessionMatches(meta.payload?.cwd || "", scope)) {
        matchedFile = file;
        break;
      }
    } catch {
      // skip
    }
  }
  if (!matchedFile) return {};

  const tail = readTail(matchedFile, DIGEST_TAIL_BYTES);
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  let pendingOrBlocked = "";
  let turnCount = 0;

  for (const line of tail.split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = (record.payload ?? {}) as Record<string, unknown>;
    if (record.type === "event_msg" && payload.type === "user_message") {
      const text = cleanText(firstText(payload.message));
      if (text) {
        turnCount += 1;
        recentUsers.push(text);
      }
    } else if (record.type === "event_msg" && payload.type === "agent_message") {
      const text = cleanText(firstText(payload.message), MAX_ASSISTANT_SUMMARY);
      if (text) latestAssistant = text;
    } else if (record.type === "response_item" && payload.type === "message") {
      const content = Array.isArray(payload.content) ? payload.content : [];
      const joined = content
        .map((item) => firstText(item))
        .filter(Boolean)
        .join(" ");
      if (payload.role === "user") {
        const text = cleanText(joined);
        if (text && !/^(# AGENTS\.md|<environment_context>|<permissions)/.test(text)) {
          turnCount += 1;
          recentUsers.push(text);
        }
      } else if (payload.role === "assistant") {
        const text = cleanText(joined, MAX_ASSISTANT_SUMMARY);
        if (text) latestAssistant = text;
      }
    } else if (
      record.type === "response_item" &&
      (payload.type === "function_call" || payload.type === "custom_tool_call")
    ) {
      const rawArgs = typeof payload.arguments === "string" ? payload.arguments : "";
      if (rawArgs) {
        for (const match of rawArgs.matchAll(
          /(?:\*\*\* (?:Update|Add|Delete) File:\s*|"(?:file_path|path)"\s*:\s*")([^\n"\\]+)/g,
        )) {
          if (match[1]) pushUnique(touchedFiles, match[1], MAX_TOUCHED_FILES);
        }
      }
    } else if (record.type === "event_msg" && payload.type === "turn_aborted") {
      pendingOrBlocked = "上一轮执行被中止";
    }
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    pendingOrBlocked,
    turnCount,
  };
}

function extractCursorDigest(
  home: string,
  directories: string[],
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  let pendingOrBlocked = session.status === "waiting" ? "Cursor 存在待用户确认的阻塞操作" : "";
  let turnCount = 0;

  for (const dir of directories) {
    const base = path.join(home, ".cursor", "projects", cursorSlug(dir), "agent-transcripts");
    const candidates = [
      path.join(base, `${session.id}.jsonl`),
      path.join(base, session.id, `${session.id}.jsonl`),
    ];
    const matched = candidates.find((file) => fs.existsSync(file));
    if (!matched) continue;
    const tail = readTail(matched, DIGEST_TAIL_BYTES);
    for (const line of tail.split("\n")) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const role = String(parsed.role || parsed.type || "").toLowerCase();
      const text = cleanText(firstText(parsed.message ?? parsed), MAX_ASSISTANT_SUMMARY);
      if (role === "user" && text) {
        turnCount += 1;
        recentUsers.push(cleanText(text));
      } else if ((role === "assistant" || role === "model") && text) {
        latestAssistant = text;
      }
      const file = extractFilePathFromInput(parsed, session.cwd);
      if (file) pushUnique(touchedFiles, file, MAX_TOUCHED_FILES);
    }
    break;
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    pendingOrBlocked,
    turnCount,
  };
}

function extractOpenCodeDigest(
  home: string,
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const dbFile = agentStoragePaths(home).openCodeDatabase;
  if (!fs.existsSync(dbFile)) return {};
  try {
    const db = new SqliteReader(dbFile, { readonly: true, fileMustExist: true });
    try {
      const rows = db
        .prepare(
          "SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 12",
        )
        .all(session.id) as Array<{ data: string }>;
      const recentUsers: string[] = [];
      let latestAssistant = "";
      let pendingOrBlocked = "";
      let turnCount = 0;
      for (const row of [...rows].reverse()) {
        try {
          const msg = JSON.parse(row.data) as Record<string, unknown>;
          const text = cleanText(firstText(msg), MAX_ASSISTANT_SUMMARY);
          if (msg.role === "user" && text) {
            turnCount += 1;
            recentUsers.push(cleanText(text));
          } else if (msg.role === "assistant" && text) {
            latestAssistant = text;
          }
          if (msg.error && typeof msg.error === "object") {
            const errName = String((msg.error as { name?: unknown }).name || "执行出错");
            pendingOrBlocked = errName;
          }
        } catch {
          // ignore malformed row
        }
      }
      return {
        recentUserRequests: recentUsers.slice(-3),
        latestAssistantSummary: latestAssistant,
        touchedFiles: [],
        pendingOrBlocked,
        turnCount,
      };
    } finally {
      db.close();
    }
  } catch {
    return {};
  }
}

function extractAntigravityUserText(raw: string): string {
  const reqMatch = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]?.trim()) return reqMatch[1].trim();
  const stripped = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
    .trim();
  return stripped;
}

function extractAntigravityDigest(
  home: string,
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const paths = agentStoragePaths(home);
  const transcriptFile = path.join(
    paths.antigravityBrainDir,
    session.id,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  let pendingOrBlocked = "";
  let turnCount = 0;

  if (fs.existsSync(transcriptFile)) {
    try {
      const tail = readTail(transcriptFile, DIGEST_TAIL_BYTES);
      for (const line of tail.split("\n")) {
        if (!line.trim()) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = String(parsed.type || "").toUpperCase();
        if (type === "USER_INPUT") {
          const text = cleanText(extractAntigravityUserText(firstText(parsed.content ?? parsed)));
          if (text) {
            turnCount += 1;
            recentUsers.push(text);
          }
        } else if (type === "PLANNER_RESPONSE") {
          const text = cleanText(firstText(parsed.content ?? parsed), MAX_ASSISTANT_SUMMARY);
          if (text) latestAssistant = text;
        }
        const directFile = extractFilePathFromInput(
          parsed.arguments ?? parsed.input ?? parsed,
          session.cwd,
        );
        if (directFile) pushUnique(touchedFiles, directFile, MAX_TOUCHED_FILES);
        if (Array.isArray(parsed.tool_calls)) {
          for (const call of parsed.tool_calls) {
            if (!call || typeof call !== "object") continue;
            const rec = call as Record<string, unknown>;
            const f = extractFilePathFromInput(rec.arguments ?? rec.input ?? rec, session.cwd);
            if (f) pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
          }
        }
        if (typeof parsed.error === "string" && parsed.error.trim()) {
          pendingOrBlocked = cleanText(parsed.error, 180);
        }
      }
    } catch {
      // fall through to DB preview
    }
  }

  if (!latestAssistant && fs.existsSync(paths.antigravitySummariesDb)) {
    try {
      const db = new SqliteReader(paths.antigravitySummariesDb, {
        readonly: true,
        fileMustExist: true,
      });
      try {
        const row = db
          .prepare("SELECT preview FROM conversation_summaries WHERE conversation_id = ?")
          .get(session.id) as { preview?: string } | undefined;
        if (row?.preview?.trim()) {
          latestAssistant = cleanText(row.preview, MAX_ASSISTANT_SUMMARY);
        }
      } finally {
        db.close();
      }
    } catch {
      // ignore
    }
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    pendingOrBlocked,
    turnCount,
  };
}

function findGrokSessionDir(home: string, session: AgentSessionRecord): string {
  const root = agentStoragePaths(home).grokSessions;
  if (!fs.existsSync(root)) return "";
  const direct = path.join(root, encodeURIComponent(session.cwd), session.id);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(root, entry.name, session.id);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    return "";
  }
  return "";
}

function extractGrokDigest(home: string, session: AgentSessionRecord): Partial<AgentSessionDigest> {
  const sessionDir = findGrokSessionDir(home, session);
  if (!sessionDir) return {};
  const historyFile = path.join(sessionDir, "chat_history.jsonl");
  const signalsFile = path.join(sessionDir, "signals.json");

  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  let pendingOrBlocked = "";
  let turnCount = 0;

  if (fs.existsSync(historyFile)) {
    try {
      const tail = readTail(historyFile, DIGEST_TAIL_BYTES);
      for (const line of tail.split("\n")) {
        if (!line.trim()) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const role = String(parsed.type || parsed.role || "").toLowerCase();
        if (role === "user") {
          const text = cleanText(
            extractGrokUserQuery(firstText(parsed.content ?? parsed.message ?? parsed)),
          );
          if (text) {
            turnCount += 1;
            recentUsers.push(text);
          }
        } else if (role === "assistant") {
          const text = cleanText(
            firstText(parsed.content ?? parsed.message ?? parsed),
            MAX_ASSISTANT_SUMMARY,
          );
          if (text) latestAssistant = text;
          if (Array.isArray(parsed.tool_calls)) {
            for (const call of parsed.tool_calls) {
              if (!call || typeof call !== "object") continue;
              const rec = call as Record<string, unknown>;
              const fn = rec.function as { arguments?: unknown } | undefined;
              let argObj: unknown = rec.arguments ?? rec.input;
              if (typeof fn?.arguments === "string") {
                try {
                  argObj = JSON.parse(fn.arguments);
                } catch {
                  // ignore
                }
              }
              const f = extractFilePathFromInput(argObj, session.cwd);
              if (f) pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
            }
          }
        } else if (role === "tool" || role === "tool_use") {
          const f = extractFilePathFromInput(
            parsed.input ?? parsed.arguments ?? parsed,
            session.cwd,
          );
          if (f) pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
        }
      }
    } catch {
      // ignore unreadable history
    }
  }

  if (fs.existsSync(signalsFile)) {
    try {
      const sig = JSON.parse(fs.readFileSync(signalsFile, "utf8")) as {
        errorCount?: number;
        toolFailureCount?: number;
        cancellationCount?: number;
      };
      if ((sig.errorCount ?? 0) > 0) {
        pendingOrBlocked = `Grok 会话记录 ${sig.errorCount} 次错误`;
      } else if ((sig.cancellationCount ?? 0) > 0 && session.status === "interrupted") {
        pendingOrBlocked = "上一轮执行已取消";
      }
    } catch {
      // ignore
    }
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    pendingOrBlocked,
    turnCount,
  };
}

/**
 * Reads local Coding Agent transcripts (Claude Code / Codex / Cursor / OpenCode / Antigravity / Grok)
 * within a Workspace scope and returns structured progress digests without modifying external state.
 */
export function listAgentSessionDigests(
  home: string,
  scope: SessionScope,
  options?: { limit?: number },
): AgentSessionDigest[] {
  const limit = Math.max(1, Math.min(30, options?.limit ?? 10));
  const sessions = listAgentSessions(home, scope).slice(0, limit);
  const directories = candidateDirectories(scope);

  return sessions.map((session) => {
    let extra: Partial<AgentSessionDigest> = {};
    if (session.tool === "claude") {
      extra = extractClaudeDigest(home, directories, session);
    } else if (session.tool === "codex") {
      extra = extractCodexDigest(home, scope, session);
    } else if (session.tool === "cursor") {
      extra = extractCursorDigest(home, directories, session);
    } else if (session.tool === "opencode") {
      extra = extractOpenCodeDigest(home, session);
    } else if (session.tool === "antigravity") {
      extra = extractAntigravityDigest(home, session);
    } else if (session.tool === "grok") {
      extra = extractGrokDigest(home, session);
    }
    const statusHint =
      extra.pendingOrBlocked ||
      (session.status === "waiting"
        ? "等待人工确认/输入"
        : session.status === "failed"
          ? "最近一轮执行失败"
          : session.status === "interrupted"
            ? "最近一轮已中断"
            : "");
    return {
      ...session,
      recentUserRequests: extra.recentUserRequests ?? (session.title ? [session.title] : []),
      latestAssistantSummary: extra.latestAssistantSummary ?? "",
      touchedFiles: extra.touchedFiles ?? [],
      pendingOrBlocked: statusHint,
      turnCount: extra.turnCount ?? 0,
    };
  });
}
