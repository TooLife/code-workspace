import fs from "node:fs";
import path from "node:path";
import { candidateDirectories, claudeSlug, cursorSlug, sessionMatches } from "./matching.ts";
import { extractGrokUserQuery } from "./providers/grok.ts";
import { listAgentSessions } from "./service.ts";
import { SqliteReader } from "./sqlite-reader.ts";
import { agentStoragePaths, firstText, readTail, walkFiles } from "./storage.ts";
import type { AgentSessionRecord, AgentSessionStatus, AgentTool, SessionScope } from "./types.ts";

export type AgentSessionPlanRef = {
  id: string;
  title: string;
  source: "file" | "inline" | "todo";
  filePath?: string;
  markdown?: string;
  updatedAt?: string;
  todoSummary?: {
    total: number;
    done: number;
    items: Array<{ text: string; status: string }>;
  };
};

export type AgentSessionMediaRef = {
  name: string;
  filePath: string;
  sizeBytes: number;
  updatedAt: string;
};

export type AgentSessionVerification = {
  command: string;
  status: "passed" | "failed" | "unknown";
  timestamp?: string;
  outputExcerpt?: string;
};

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
  writtenFiles?: string[];
  createdFiles?: string[];
  plans?: AgentSessionPlanRef[];
  mediaFiles?: AgentSessionMediaRef[];
  verifications?: AgentSessionVerification[];
  pendingOrBlocked: string;
  turnCount: number;
};

const DIGEST_TAIL_BYTES = 128 * 1024;
const MAX_SNIPPET = 280;
const MAX_ASSISTANT_SUMMARY = 600;
const MAX_TOUCHED_FILES = 20;
const MAX_VERIFICATIONS = 8;

const WRITE_TOOL_RE =
  /^(?:write|write_file|write_to_file|create_file|create|edit|edit_file|multiedit|multi_edit|str_replace|strreplace|replace_file_content|multi_replace_file_content|apply_patch|patch|notebookedit|update_file)$/i;
const CREATE_TOOL_RE = /^(?:write|write_file|write_to_file|create_file|create)$/i;
const SHELL_TOOL_RE =
  /^(?:bash|shell|terminal|exec|exec_command|run_command|command|run_shell_command)$/i;

const VERIFICATION_CMD_RE =
  /\b(?:npm\s+(?:run\s+)?(?:test|check|build|typecheck|lint|format:check|structure:check)|pnpm\s+(?:test|build|lint|typecheck)|yarn\s+(?:test|build|lint)|vitest|jest|pytest|uv\s+run\s+pytest|mvn\s+[^\n]*(?:test|compile|verify|package)|gradle\w*\s+[^\n]*(?:test|check|build)|cargo\s+(?:test|check|build)|go\s+(?:test|build)|tsc\b|ruff\b|eslint\b|mypy\b|make\s+(?:test|check|build))\b/i;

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

function headingOrBasename(filePath: string, fallbackName?: string): string {
  try {
    const head = fs.readFileSync(filePath, "utf8").slice(0, 2048);
    const cleaned = head.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const h1 = cleaned.match(/^#\s+(.+)$/m);
    if (h1?.[1]?.trim()) return cleanText(h1[1], 100);
  } catch {
    // fallback to basename
  }
  return fallbackName || path.basename(filePath);
}

function inferVerificationStatus(
  isError: boolean | undefined,
  output: string,
): "passed" | "failed" | "unknown" {
  if (isError === true) return "failed";
  if (
    /(?:exit(?:ed)?(?:\s+with)?\s+code\s+[1-9]|command failed|failed\s+\d|tests?\s+failed|error:|traceback\s+\()/i.test(
      output,
    )
  ) {
    return "failed";
  }
  if (
    isError === false ||
    /(?:exit(?:ed)?(?:\s+with)?\s+code\s+0|\d+\s+passed|pass(?:ed)?\b|build succeeded|compiled successfully)/i.test(
      output,
    )
  ) {
    return "passed";
  }
  return "unknown";
}

function pushVerification(list: AgentSessionVerification[], item: AgentSessionVerification): void {
  const cmd = cleanText(item.command, 200);
  if (!cmd || !VERIFICATION_CMD_RE.test(cmd)) return;
  const idx = list.findIndex((existing) => existing.command === cmd);
  const normalized: AgentSessionVerification = {
    command: cmd,
    status: item.status,
    ...(item.timestamp ? { timestamp: item.timestamp } : {}),
    ...(item.outputExcerpt ? { outputExcerpt: cleanText(item.outputExcerpt, 400) } : {}),
  };
  if (idx >= 0) {
    list[idx] = normalized;
  } else {
    list.push(normalized);
    if (list.length > MAX_VERIFICATIONS) list.shift();
  }
}

function extractCommandFromInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  const raw =
    (typeof rec.command === "string" && rec.command) ||
    (typeof rec.CommandLine === "string" && rec.CommandLine) ||
    (typeof rec.cmd === "string" && rec.cmd) ||
    "";
  return raw.trim();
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

function extractRawFilePathFromInput(input: unknown): string {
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
  return raw.trim();
}

function isPlanMarkdownPath(
  rawPath: string,
  claudePlansDir: string,
  cursorPlansDir: string,
): boolean {
  if (!rawPath || !rawPath.toLowerCase().endsWith(".md")) return false;
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : "";
  if (resolved) {
    const norm = resolved.replaceAll("\\", "/").toLowerCase();
    const claudeNorm = path.resolve(claudePlansDir).replaceAll("\\", "/").toLowerCase();
    const cursorNorm = path.resolve(cursorPlansDir).replaceAll("\\", "/").toLowerCase();
    if (norm.startsWith(claudeNorm + "/") || norm.startsWith(cursorNorm + "/")) return true;
    if (norm.includes("/.cursor/plans/")) return true;
  }
  return /(?:^|\/)(?:plan|implementation_plan|task|walkthrough)[^/]*\.md$/i.test(
    rawPath.replaceAll("\\", "/"),
  );
}

function extractClaudeDigest(
  home: string,
  directories: string[],
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const storagePaths = agentStoragePaths(home);
  const candidates: string[] = [];
  for (const dir of directories) {
    const slugs = [...new Set([claudeSlug(dir), path.resolve(dir).replace(/[^A-Za-z0-9]/g, "-")])];
    for (const slug of slugs) {
      const root = path.join(storagePaths.claudeProjects, slug);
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
  const writtenFiles: string[] = [];
  const createdFiles: string[] = [];
  const plans: AgentSessionPlanRef[] = [];
  const seenPlanKeys = new Set<string>();
  const verifications: AgentSessionVerification[] = [];
  const pendingShellById = new Map<string, { command: string; timestamp?: string }>();
  let latestTodoPlan: AgentSessionPlanRef | null = null;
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
    const ts = typeof parsed.timestamp === "string" ? parsed.timestamp : undefined;
    const role =
      parsed.type === "user" || parsed.role === "user"
        ? "user"
        : parsed.type === "assistant" || parsed.role === "assistant"
          ? "assistant"
          : "";
    if (role === "user") {
      const msg = (parsed.message ?? parsed) as Record<string, unknown>;
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const shellCall = pendingShellById.get(b.tool_use_id);
            if (shellCall) {
              pendingShellById.delete(b.tool_use_id);
              const outText = firstText(b.content ?? b);
              pushVerification(verifications, {
                command: shellCall.command,
                status: inferVerificationStatus(Boolean(b.is_error), outText),
                timestamp: ts || shellCall.timestamp,
                outputExcerpt: outText,
              });
            }
          }
        }
      }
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
            const toolName = String(b.name || "");
            const toolId = typeof b.id === "string" ? b.id : "";
            const file = extractFilePathFromInput(b.input, session.cwd);
            const rawFile = extractRawFilePathFromInput(b.input);
            if (file) pushUnique(touchedFiles, file, MAX_TOUCHED_FILES);
            if (file && WRITE_TOOL_RE.test(toolName)) {
              pushUnique(writtenFiles, file, MAX_TOUCHED_FILES);
              if (CREATE_TOOL_RE.test(toolName)) {
                pushUnique(createdFiles, file, MAX_TOUCHED_FILES);
              }
            }
            if (
              rawFile &&
              path.isAbsolute(rawFile) &&
              fs.existsSync(rawFile) &&
              isPlanMarkdownPath(rawFile, storagePaths.claudePlans, storagePaths.cursorPlans)
            ) {
              const resolved = path.resolve(rawFile);
              if (!seenPlanKeys.has(resolved)) {
                seenPlanKeys.add(resolved);
                const st = fs.statSync(resolved);
                plans.push({
                  id: `claude-plan:${session.id}:${path.basename(resolved)}`,
                  title: headingOrBasename(resolved),
                  source: "file",
                  filePath: resolved,
                  updatedAt: new Date(st.mtimeMs).toISOString(),
                });
              }
            }
            if (/^ExitPlanMode$/i.test(toolName) && b.input && typeof b.input === "object") {
              const planMd = String((b.input as Record<string, unknown>).plan || "").trim();
              if (planMd) {
                const key = `inline:${planMd.slice(0, 80)}`;
                if (!seenPlanKeys.has(key)) {
                  seenPlanKeys.add(key);
                  const h1 = planMd.match(/^#\s+(.+)$/m)?.[1]?.trim();
                  plans.push({
                    id: `claude-inline:${session.id}:${plans.length + 1}`,
                    title: cleanText(h1 || session.title || "Claude 实施计划", 100),
                    source: "inline",
                    markdown: planMd,
                    updatedAt: ts || session.updatedAt,
                  });
                }
              }
            }
            if (
              /^(?:TodoWrite|TaskCreate)$/i.test(toolName) &&
              b.input &&
              typeof b.input === "object"
            ) {
              const inp = b.input as Record<string, unknown>;
              const rawTodos = Array.isArray(inp.todos) ? inp.todos : [];
              if (rawTodos.length > 0) {
                const items = rawTodos
                  .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
                  .map((t) => ({
                    text: cleanText(String(t.content || t.subject || t.text || ""), 160),
                    status: String(t.status || "pending"),
                  }))
                  .filter((t) => Boolean(t.text));
                if (items.length > 0) {
                  const done = items.filter(
                    (i) => i.status === "completed" || i.status === "done",
                  ).length;
                  const md = [
                    `# ${session.title || "Claude 任务清单"}`,
                    "",
                    ...items.map(
                      (i) =>
                        `- [${i.status === "completed" || i.status === "done" ? "x" : " "}] ${i.text} (${i.status})`,
                    ),
                  ].join("\n");
                  latestTodoPlan = {
                    id: `claude-todo:${session.id}`,
                    title: `${session.title || "Claude"} · 任务清单 (${done}/${items.length})`,
                    source: "todo",
                    markdown: md,
                    updatedAt: ts || session.updatedAt,
                    todoSummary: { total: items.length, done, items },
                  };
                }
              }
            }
            if (SHELL_TOOL_RE.test(toolName)) {
              const cmd = extractCommandFromInput(b.input);
              if (cmd && VERIFICATION_CMD_RE.test(cmd)) {
                if (toolId) pendingShellById.set(toolId, { command: cmd, timestamp: ts });
                else
                  pushVerification(verifications, {
                    command: cmd,
                    status: "unknown",
                    timestamp: ts,
                  });
              }
            }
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

  for (const leftover of pendingShellById.values()) {
    pushVerification(verifications, {
      command: leftover.command,
      status: "unknown",
      timestamp: leftover.timestamp,
    });
  }
  if (latestTodoPlan) plans.push(latestTodoPlan);

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    writtenFiles,
    createdFiles,
    plans,
    verifications,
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
  const writtenFiles: string[] = [];
  const createdFiles: string[] = [];
  const plans: AgentSessionPlanRef[] = [];
  let latestCodexTodo: AgentSessionPlanRef | null = null;
  const verifications: AgentSessionVerification[] = [];
  const pendingCmdByCallId = new Map<string, { command: string; timestamp?: string }>();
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
    const ts = typeof record.timestamp === "string" ? record.timestamp : undefined;
    const payload = (record.payload ?? {}) as Record<string, unknown>;
    if (record.type === "event_msg" && payload.type === "user_message") {
      const text = cleanText(firstText(payload.message));
      if (text) {
        turnCount += 1;
        recentUsers.push(text);
      }
    } else if (record.type === "event_msg" && payload.type === "agent_message") {
      const rawMsg = firstText(payload.message);
      const proposed = rawMsg.match(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/i);
      if (proposed?.[1]?.trim()) {
        const planMd = proposed[1].trim();
        const h1 = planMd.match(/^#\s+(.+)$/m)?.[1]?.trim();
        plans.push({
          id: `codex-plan:${session.id}:${plans.length + 1}`,
          title: cleanText(h1 || session.title || "Codex 实施计划", 100),
          source: "inline",
          markdown: planMd,
          updatedAt: ts || session.updatedAt,
        });
      }
      const text = cleanText(rawMsg, MAX_ASSISTANT_SUMMARY);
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
        const proposed = joined.match(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/i);
        if (proposed?.[1]?.trim()) {
          const planMd = proposed[1].trim();
          const h1 = planMd.match(/^#\s+(.+)$/m)?.[1]?.trim();
          plans.push({
            id: `codex-plan:${session.id}:${plans.length + 1}`,
            title: cleanText(h1 || session.title || "Codex 实施计划", 100),
            source: "inline",
            markdown: planMd,
            updatedAt: ts || session.updatedAt,
          });
        }
        const text = cleanText(joined, MAX_ASSISTANT_SUMMARY);
        if (text) latestAssistant = text;
      }
    } else if (
      record.type === "response_item" &&
      (payload.type === "function_call" || payload.type === "custom_tool_call")
    ) {
      const toolName = String(payload.name || "");
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const rawArgs =
        typeof payload.arguments === "string"
          ? payload.arguments
          : typeof payload.input === "string"
            ? payload.input
            : "";

      if (toolName === "update_plan" && rawArgs) {
        try {
          const parsedArgs = JSON.parse(rawArgs) as {
            explanation?: string;
            plan?: Array<{ step?: string; status?: string }>;
          };
          const steps = (parsedArgs.plan ?? [])
            .map((s) => ({
              text: cleanText(String(s.step || ""), 180),
              status: String(s.status || "pending"),
            }))
            .filter((s) => Boolean(s.text));
          if (steps.length > 0) {
            const done = steps.filter((s) => s.status === "completed").length;
            const md = [
              `# ${session.title || "Codex 执行计划"}`,
              ...(parsedArgs.explanation ? ["", parsedArgs.explanation] : []),
              "",
              ...steps.map(
                (s) => `- [${s.status === "completed" ? "x" : " "}] ${s.text} (${s.status})`,
              ),
            ].join("\n");
            latestCodexTodo = {
              id: `codex-todo:${session.id}`,
              title: `${session.title || "Codex"} · 计划步骤 (${done}/${steps.length})`,
              source: "todo",
              markdown: md,
              updatedAt: ts || session.updatedAt,
              todoSummary: { total: steps.length, done, items: steps },
            };
          }
        } catch {
          // ignore malformed update_plan args
        }
      }

      if (rawArgs) {
        for (const match of rawArgs.matchAll(/\*\*\* (Update|Add|Delete) File:\s*([^\n\\]+)/g)) {
          const verb = match[1];
          const target = (match[2] || "").trim();
          if (target) {
            pushUnique(touchedFiles, target, MAX_TOUCHED_FILES);
            pushUnique(writtenFiles, target, MAX_TOUCHED_FILES);
            if (verb === "Add") pushUnique(createdFiles, target, MAX_TOUCHED_FILES);
          }
        }
        for (const match of rawArgs.matchAll(/"(?:file_path|path)"\s*:\s*"([^\n"\\]+)"/g)) {
          if (match[1]) {
            pushUnique(touchedFiles, match[1], MAX_TOUCHED_FILES);
            if (WRITE_TOOL_RE.test(toolName)) {
              pushUnique(writtenFiles, match[1], MAX_TOUCHED_FILES);
            }
          }
        }
        if (SHELL_TOOL_RE.test(toolName)) {
          try {
            const parsedCmd = JSON.parse(rawArgs) as Record<string, unknown>;
            const cmd = extractCommandFromInput(parsedCmd);
            if (cmd && VERIFICATION_CMD_RE.test(cmd)) {
              if (callId) pendingCmdByCallId.set(callId, { command: cmd, timestamp: ts });
              else
                pushVerification(verifications, { command: cmd, status: "unknown", timestamp: ts });
            }
          } catch {
            // ignore non-json shell args
          }
        }
      }
    } else if (record.type === "response_item" && payload.type === "function_call_output") {
      const callId = typeof payload.call_id === "string" ? payload.call_id : "";
      const pending = callId ? pendingCmdByCallId.get(callId) : undefined;
      if (pending) {
        pendingCmdByCallId.delete(callId);
        const out = typeof payload.output === "string" ? payload.output : firstText(payload.output);
        pushVerification(verifications, {
          command: pending.command,
          status: inferVerificationStatus(undefined, out),
          timestamp: ts || pending.timestamp,
          outputExcerpt: out,
        });
      }
    } else if (record.type === "event_msg" && payload.type === "turn_aborted") {
      pendingOrBlocked = "上一轮执行被中止";
    }
  }

  for (const leftover of pendingCmdByCallId.values()) {
    pushVerification(verifications, {
      command: leftover.command,
      status: "unknown",
      timestamp: leftover.timestamp,
    });
  }
  if (latestCodexTodo) plans.push(latestCodexTodo);

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    writtenFiles,
    createdFiles,
    plans,
    verifications,
    pendingOrBlocked,
    turnCount,
  };
}

function extractCursorDigest(
  home: string,
  directories: string[],
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const storagePaths = agentStoragePaths(home);
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  const writtenFiles: string[] = [];
  const createdFiles: string[] = [];
  const plans: AgentSessionPlanRef[] = [];
  const seenPlanFiles = new Set<string>();
  const verifications: AgentSessionVerification[] = [];
  let pendingOrBlocked = session.status === "waiting" ? "Cursor 存在待用户确认的阻塞操作" : "";
  let turnCount = 0;

  // Scan project-local .cursor/plans/*.md directories
  for (const dir of directories) {
    const localPlanDir = path.join(dir, ".cursor", "plans");
    if (!fs.existsSync(localPlanDir)) continue;
    try {
      for (const entry of fs.readdirSync(localPlanDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
        const full = path.resolve(path.join(localPlanDir, entry.name));
        if (seenPlanFiles.has(full)) continue;
        seenPlanFiles.add(full);
        const st = fs.statSync(full);
        plans.push({
          id: `cursor-plan:${entry.name}`,
          title: headingOrBasename(full, entry.name),
          source: "file",
          filePath: full,
          updatedAt: new Date(st.mtimeMs).toISOString(),
        });
      }
    } catch {
      // ignore unreadable .cursor/plans
    }
  }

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
      const toolName = String(parsed.toolName || parsed.tool_name || parsed.name || "");
      const toolInput = parsed.input ?? parsed.args ?? parsed;
      const file = extractFilePathFromInput(toolInput, session.cwd);
      const rawFile = extractRawFilePathFromInput(toolInput);
      if (file) pushUnique(touchedFiles, file, MAX_TOUCHED_FILES);
      if (file && toolName && WRITE_TOOL_RE.test(toolName)) {
        pushUnique(writtenFiles, file, MAX_TOUCHED_FILES);
        if (CREATE_TOOL_RE.test(toolName)) pushUnique(createdFiles, file, MAX_TOUCHED_FILES);
      }
      if (
        rawFile &&
        path.isAbsolute(rawFile) &&
        fs.existsSync(rawFile) &&
        isPlanMarkdownPath(rawFile, storagePaths.claudePlans, storagePaths.cursorPlans)
      ) {
        const resolved = path.resolve(rawFile);
        if (!seenPlanFiles.has(resolved)) {
          seenPlanFiles.add(resolved);
          const st = fs.statSync(resolved);
          plans.push({
            id: `cursor-plan:${session.id}:${path.basename(resolved)}`,
            title: headingOrBasename(resolved),
            source: "file",
            filePath: resolved,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        }
      }
      if (toolName && SHELL_TOOL_RE.test(toolName)) {
        const cmd = extractCommandFromInput(toolInput);
        if (cmd && VERIFICATION_CMD_RE.test(cmd)) {
          pushVerification(verifications, { command: cmd, status: "unknown" });
        }
      }
    }
    break;
  }

  return {
    recentUserRequests: recentUsers.slice(-3),
    latestAssistantSummary: latestAssistant,
    touchedFiles,
    writtenFiles,
    createdFiles,
    plans,
    verifications,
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
        writtenFiles: [],
        createdFiles: [],
        plans: [],
        verifications: [],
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

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

function extractAntigravityDigest(
  home: string,
  session: AgentSessionRecord,
): Partial<AgentSessionDigest> {
  const paths = agentStoragePaths(home);
  const brainDir = path.join(paths.antigravityBrainDir, session.id);
  const transcriptFile = path.join(brainDir, ".system_generated", "logs", "transcript.jsonl");
  const recentUsers: string[] = [];
  let latestAssistant = "";
  const touchedFiles: string[] = [];
  const writtenFiles: string[] = [];
  const createdFiles: string[] = [];
  const plans: AgentSessionPlanRef[] = [];
  const mediaFiles: AgentSessionMediaRef[] = [];
  const verifications: AgentSessionVerification[] = [];
  let pendingOrBlocked = "";
  let turnCount = 0;

  // 1. Scan top-level Antigravity Brain artifacts (*.md plans/walkthroughs & media screenshots)
  if (fs.existsSync(brainDir)) {
    try {
      for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name.startsWith(".") || entry.name.includes(".resolved")) continue;
        const full = path.resolve(path.join(brainDir, entry.name));
        const st = fs.statSync(full);
        if (entry.name.toLowerCase().endsWith(".md")) {
          plans.push({
            id: `antigravity-artifact:${session.id}:${entry.name}`,
            title: headingOrBasename(full, entry.name),
            source: "file",
            filePath: full,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        } else if (IMAGE_EXT_RE.test(entry.name)) {
          mediaFiles.push({
            name: entry.name,
            filePath: full,
            sizeBytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        }
      }
    } catch {
      // ignore unreadable brain dir
    }
  }

  // 2. Parse transcript tail for summary, file edits & verification commands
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
        const ts = typeof parsed.timestamp === "string" ? parsed.timestamp : undefined;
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
            const name = String(rec.name || rec.tool_name || "");
            const argsObj = rec.arguments ?? rec.input ?? rec;
            const f = extractFilePathFromInput(argsObj, session.cwd);
            if (f) {
              pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
              if (WRITE_TOOL_RE.test(name)) {
                pushUnique(writtenFiles, f, MAX_TOUCHED_FILES);
                if (CREATE_TOOL_RE.test(name)) pushUnique(createdFiles, f, MAX_TOUCHED_FILES);
              }
            }
            if (SHELL_TOOL_RE.test(name)) {
              const cmd = extractCommandFromInput(argsObj);
              if (cmd && VERIFICATION_CMD_RE.test(cmd)) {
                pushVerification(verifications, {
                  command: cmd,
                  status: "unknown",
                  timestamp: ts,
                });
              }
            }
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
    writtenFiles,
    createdFiles,
    plans,
    mediaFiles,
    verifications,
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
  const writtenFiles: string[] = [];
  const createdFiles: string[] = [];
  const verifications: AgentSessionVerification[] = [];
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
              const fn = rec.function as { name?: string; arguments?: unknown } | undefined;
              const toolName = String(fn?.name || rec.name || "");
              let argObj: unknown = rec.arguments ?? rec.input;
              if (typeof fn?.arguments === "string") {
                try {
                  argObj = JSON.parse(fn.arguments);
                } catch {
                  // ignore
                }
              }
              const f = extractFilePathFromInput(argObj, session.cwd);
              if (f) {
                pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
                if (WRITE_TOOL_RE.test(toolName)) {
                  pushUnique(writtenFiles, f, MAX_TOUCHED_FILES);
                  if (CREATE_TOOL_RE.test(toolName)) pushUnique(createdFiles, f, MAX_TOUCHED_FILES);
                }
              }
              if (SHELL_TOOL_RE.test(toolName)) {
                const cmd = extractCommandFromInput(argObj);
                if (cmd && VERIFICATION_CMD_RE.test(cmd)) {
                  pushVerification(verifications, { command: cmd, status: "unknown" });
                }
              }
            }
          }
        } else if (role === "tool" || role === "tool_use") {
          const toolName = String(parsed.name || parsed.tool_name || "");
          const inputObj = parsed.input ?? parsed.arguments ?? parsed;
          const f = extractFilePathFromInput(inputObj, session.cwd);
          if (f) {
            pushUnique(touchedFiles, f, MAX_TOUCHED_FILES);
            if (toolName && WRITE_TOOL_RE.test(toolName)) {
              pushUnique(writtenFiles, f, MAX_TOUCHED_FILES);
            }
          }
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
    writtenFiles,
    createdFiles,
    plans: [],
    verifications,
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
      ...(extra.writtenFiles?.length ? { writtenFiles: extra.writtenFiles } : {}),
      ...(extra.createdFiles?.length ? { createdFiles: extra.createdFiles } : {}),
      ...(extra.plans?.length ? { plans: extra.plans } : {}),
      ...(extra.mediaFiles?.length ? { mediaFiles: extra.mediaFiles } : {}),
      ...(extra.verifications?.length ? { verifications: extra.verifications } : {}),
      pendingOrBlocked: statusHint,
      turnCount: extra.turnCount ?? 0,
    };
  });
}
