/**
 * 本机 CLI Agent 分层协议适配器（Tier 1 结构化流式 + 多轮续聊 / Tier 2 通用纯文本托管）。
 * Tier 1 覆盖 Claude Code CLI / Cursor Agent CLI / Grok Build CLI（均原生支持 stream-json + --resume + plan/edit/auto）；
 * Tier 2 覆盖 Codex CLI / OpenCode CLI。
 */
import fs from "node:fs";
import path from "node:path";

export const MANAGED_CLI_TOOLS = [
  "claudecode-cli",
  "codex-cli",
  "cursor-cli",
  "opencode-cli",
  "grok-cli",
] as const;

export type ManagedCliTool = (typeof MANAGED_CLI_TOOLS)[number];

export const TIER1_CLI_TOOLS = ["claudecode-cli", "cursor-cli", "grok-cli"] as const;
export type Tier1CliTool = (typeof TIER1_CLI_TOOLS)[number];
export type ManagedCliTier = "tier1" | "tier2";

export const MANAGED_CLI_PERMISSION_MODES = ["plan", "edit", "auto"] as const;
export type ManagedCliPermissionMode = (typeof MANAGED_CLI_PERMISSION_MODES)[number];

export type ManagedCliUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
};

export type ManagedCliEventKind =
  | "session_init"
  | "thinking"
  | "assistant_text"
  | "tool_use"
  | "tool_result"
  | "result"
  | "error"
  | "status";

export type ManagedCliStructuredEvent = {
  seq: number;
  timestamp: string;
  kind: ManagedCliEventKind;
  summary: string;
  detail?: string;
  toolName?: string;
  toolId?: string;
  filePath?: string;
  isError?: boolean;
  sessionId?: string;
  model?: string;
  usage?: ManagedCliUsage;
};

export type ManagedCliInvocationOptions = {
  permissionMode?: ManagedCliPermissionMode;
  resumeSessionId?: string;
  addDirs?: string[];
  /** 可选，仅对支持原生单次注入的 CLI（如 Claude Code `--mcp-config`）注入本机回环 MCP 配置。 */
  mcpConfigPath?: string;
};

export function isManagedCliTool(value: unknown): value is ManagedCliTool {
  return typeof value === "string" && (MANAGED_CLI_TOOLS as readonly string[]).includes(value);
}

export function isTier1CliTool(tool: ManagedCliTool): tool is Tier1CliTool {
  return (TIER1_CLI_TOOLS as readonly string[]).includes(tool);
}

export function cliToolTier(tool: ManagedCliTool): ManagedCliTier {
  return isTier1CliTool(tool) ? "tier1" : "tier2";
}

export function normalizePermissionMode(value: unknown): ManagedCliPermissionMode {
  if (value === "plan" || value === "edit" || value === "auto") return value;
  return "edit";
}

/**
 * 构建后台托管（非交互）模式的可执行命令与参数数组。
 * Tier 1（Claude Code / Cursor CLI）使用原生 `stream-json` 与 `--resume`、`--add-dir`、三档权限；
 * Tier 2 维持各工具非交互纯文本参数并在权限档位可映射时安全透传。
 */
export function buildManagedCliInvocation(
  tool: ManagedCliTool,
  executable: string,
  prompt: string,
  options?: ManagedCliInvocationOptions,
): { command: string; args: string[] } {
  const cleanPrompt = prompt.trim();
  const permissionMode = normalizePermissionMode(options?.permissionMode);
  const resumeSessionId = options?.resumeSessionId?.trim() || "";
  const addDirs = [
    ...new Set(
      (options?.addDirs ?? [])
        .map((dir) => dir.trim())
        .filter((dir) => Boolean(dir) && path.isAbsolute(dir)),
    ),
  ];

  if (tool === "claudecode-cli") {
    const claudePerm =
      permissionMode === "plan"
        ? "plan"
        : permissionMode === "auto"
          ? "bypassPermissions"
          : "acceptEdits";
    const args = [
      "-p",
      cleanPrompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      claudePerm,
    ];
    if (resumeSessionId) {
      args.push("--resume", resumeSessionId);
    }
    for (const dir of addDirs) {
      args.push("--add-dir", dir);
    }
    if (options?.mcpConfigPath?.trim()) {
      args.push("--mcp-config", options.mcpConfigPath.trim());
    }
    return { command: executable, args };
  }

  if (tool === "cursor-cli") {
    const args = ["--print", "--output-format", "stream-json", "--trust"];
    if (permissionMode === "plan") {
      args.push("--mode", "plan");
    } else if (permissionMode === "auto") {
      args.push("--force");
    }
    if (resumeSessionId) {
      args.push("--resume", resumeSessionId);
    }
    for (const dir of addDirs) {
      args.push("--add-dir", dir);
    }
    args.push(cleanPrompt);
    return { command: executable, args };
  }

  if (tool === "codex-cli") {
    const args = ["exec"];
    if (permissionMode === "plan") {
      args.push("-s", "read-only");
    } else if (permissionMode === "auto") {
      args.push("--full-auto");
    }
    args.push(cleanPrompt);
    return { command: executable, args };
  }

  if (tool === "opencode-cli") {
    const args = ["run"];
    if (permissionMode === "auto") {
      args.push("--auto");
    }
    args.push(cleanPrompt);
    return { command: executable, args };
  }

  const grokPerm =
    permissionMode === "plan"
      ? "plan"
      : permissionMode === "auto"
        ? "bypassPermissions"
        : "acceptEdits";
  const grokArgs = [
    "-p",
    cleanPrompt,
    "--output-format",
    "stream-json",
    "--permission-mode",
    grokPerm,
  ];
  if (permissionMode === "auto") {
    grokArgs.push("--always-approve");
  }
  if (resumeSessionId) {
    grokArgs.push("--resume", resumeSessionId);
  }
  for (const dir of addDirs) {
    grokArgs.push("--add-dir", dir);
  }
  return { command: executable, args: grokArgs };
}

const MAX_ASSISTANT_SUMMARY_CHARS = 48_000;

function clipText(raw: string, maxLen: number): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

function oneLine(raw: string, maxLen = 140): string {
  return clipText(raw.replace(/\s+/g, " "), maxLen);
}

function normalizeDisplayPath(raw: string, cwd: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (cwd && path.isAbsolute(trimmed)) {
    const bases = [cwd];
    try {
      const realCwd = fs.realpathSync(cwd);
      if (realCwd && realCwd !== cwd) bases.push(realCwd);
    } catch {
      // ignore unavailable cwd realpath
    }
    const targets = [trimmed];
    try {
      if (fs.existsSync(trimmed)) {
        const realTarget = fs.realpathSync(trimmed);
        if (realTarget && realTarget !== trimmed) targets.push(realTarget);
      }
    } catch {
      // ignore unavailable target realpath
    }
    for (const base of bases) {
      for (const target of targets) {
        const rel = path.relative(base, target);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          return rel.replaceAll("\\", "/");
        }
      }
    }
  }
  return trimmed.replaceAll("\\", "/");
}

function extractFileOrCommandHint(
  input: unknown,
  cwd: string,
): { filePath?: string; detail?: string } {
  if (!input || typeof input !== "object") return {};
  const rec = input as Record<string, unknown>;
  const rawPath =
    (typeof rec.file_path === "string" && rec.file_path) ||
    (typeof rec.path === "string" && rec.path) ||
    (typeof rec.target_file === "string" && rec.target_file) ||
    (typeof rec.filePath === "string" && rec.filePath) ||
    (typeof rec.filename === "string" && rec.filename) ||
    (typeof rec.notebook_path === "string" && rec.notebook_path) ||
    "";
  const filePath = rawPath ? normalizeDisplayPath(rawPath, cwd) : "";
  const command = typeof rec.command === "string" ? oneLine(rec.command, 180) : "";
  const pattern =
    (typeof rec.pattern === "string" && rec.pattern) ||
    (typeof rec.query === "string" && rec.query) ||
    "";
  const detail = command || (pattern ? `pattern: ${oneLine(pattern, 120)}` : filePath || "");
  return {
    ...(filePath ? { filePath } : {}),
    ...(detail ? { detail } : {}),
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") parts.push(rec.text);
        else if (typeof rec.content === "string") parts.push(rec.content);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.stdout === "string") return rec.stdout;
    if (typeof rec.stderr === "string") return rec.stderr;
    if (typeof rec.error === "string") return rec.error;
  }
  return "";
}

function parseUsage(raw: Record<string, unknown>): ManagedCliUsage | undefined {
  const usageObj =
    raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const inputTokens = num(usageObj?.input_tokens ?? usageObj?.inputTokens);
  const outputTokens = num(usageObj?.output_tokens ?? usageObj?.outputTokens);
  const cacheReadTokens = num(
    usageObj?.cache_read_input_tokens ?? usageObj?.cacheReadTokens ?? usageObj?.cached_input_tokens,
  );
  const cacheWriteTokens = num(usageObj?.cache_creation_input_tokens ?? usageObj?.cacheWriteTokens);
  const costUsd = num(raw.total_cost_usd ?? raw.cost_usd ?? usageObj?.costUsd);
  const durationMs = num(raw.duration_ms ?? raw.durationMs);
  const numTurns = num(raw.num_turns ?? raw.numTurns);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    costUsd === undefined &&
    durationMs === undefined &&
    numTurns === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(numTurns !== undefined ? { numTurns } : {}),
  };
}

function prettyCursorToolName(rawKey: string): string {
  const stripped = rawKey.replace(/ToolCall$/i, "");
  if (!stripped) return "Tool";
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export type ParsedStreamLineResult = {
  /** 是否被成功解析为结构化 JSON 事件行。 */
  structured: boolean;
  events: Omit<ManagedCliStructuredEvent, "seq" | "timestamp">[];
  sessionId?: string;
  model?: string;
  usage?: ManagedCliUsage;
  assistantSummary?: string;
  readableLog?: string;
};

function parseClaudeStreamRecord(
  rec: Record<string, unknown>,
  cwd: string,
): ParsedStreamLineResult {
  const events: Omit<ManagedCliStructuredEvent, "seq" | "timestamp">[] = [];
  const type = String(rec.type || "");
  const sessionId =
    typeof rec.session_id === "string" && rec.session_id.trim() ? rec.session_id.trim() : undefined;
  let model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;
  let usage = parseUsage(rec);
  let assistantSummary: string | undefined;
  const logLines: string[] = [];

  if (type === "system") {
    const subtype = String(rec.subtype || "");
    if (subtype === "init") {
      events.push({
        kind: "session_init",
        summary: model ? `会话已建立（${model}）` : "CLI 会话已建立",
        ...(sessionId ? { sessionId } : {}),
        ...(model ? { model } : {}),
      });
      logLines.push(`[init] session=${sessionId || "-"}${model ? ` model=${model}` : ""}`);
    } else if (
      subtype === "task_started" ||
      subtype === "task_notification" ||
      subtype === "compact_boundary" ||
      subtype === "api_retry"
    ) {
      const desc =
        (typeof rec.description === "string" && rec.description) ||
        (typeof rec.summary === "string" && rec.summary) ||
        (typeof rec.message === "string" && rec.message) ||
        subtype;
      events.push({ kind: "status", summary: oneLine(desc, 140) });
    }
    return {
      structured: true,
      events,
      sessionId,
      model,
      readableLog: logLines.join("\n"),
    };
  }

  if (type === "assistant") {
    const message =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : {};
    if (!model && typeof message.model === "string" && message.model.trim()) {
      model = message.model.trim();
    }
    if (!usage) usage = parseUsage(message);
    const content = message.content;
    if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          events.push({
            kind: "thinking",
            summary: oneLine(b.thinking, 120),
            detail: clipText(b.thinking, 1200),
          });
        } else if (b.type === "tool_use") {
          const toolName = String(b.name || "Tool");
          const toolId = typeof b.id === "string" ? b.id : undefined;
          const hint = extractFileOrCommandHint(b.input, cwd);
          const summary = hint.detail ? `${toolName} · ${hint.detail}` : `调用工具 ${toolName}`;
          events.push({
            kind: "tool_use",
            summary: oneLine(summary, 160),
            toolName,
            ...(toolId ? { toolId } : {}),
            ...(hint.filePath ? { filePath: hint.filePath } : {}),
            ...(hint.detail ? { detail: hint.detail } : {}),
          });
          logLines.push(`[tool] ${summary}`);
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          textParts.push(b.text.trim());
        }
      }
      if (textParts.length) {
        const joined = textParts.join("\n\n");
        assistantSummary = clipText(joined, MAX_ASSISTANT_SUMMARY_CHARS);
        events.push({
          kind: "assistant_text",
          summary: oneLine(joined, 160),
          detail: clipText(joined, MAX_ASSISTANT_SUMMARY_CHARS),
        });
        logLines.push(joined);
      }
    }
    return {
      structured: true,
      events,
      sessionId,
      model,
      usage,
      assistantSummary,
      readableLog: logLines.join("\n"),
    };
  }

  if (type === "user") {
    const message =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : {};
    const content = message.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "tool_result") continue;
        const toolId = typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
        const isError = Boolean(b.is_error);
        const rawText = extractTextFromContent(b.content);
        const preview = oneLine(rawText, 140);
        events.push({
          kind: "tool_result",
          summary: isError
            ? `工具执行失败${preview ? `：${preview}` : ""}`
            : preview || "工具执行完成",
          ...(rawText ? { detail: clipText(rawText, 1200) } : {}),
          ...(toolId ? { toolId } : {}),
          isError,
        });
      }
    }
    return { structured: true, events, sessionId };
  }

  if (type === "result") {
    const isError = Boolean(rec.is_error) || String(rec.subtype || "").startsWith("error");
    const resultText = typeof rec.result === "string" ? rec.result.trim() : "";
    if (resultText) {
      assistantSummary = clipText(resultText, MAX_ASSISTANT_SUMMARY_CHARS);
      logLines.push(resultText);
    }
    events.push({
      kind: isError ? "error" : "result",
      summary: isError
        ? `执行失败${resultText ? `：${oneLine(resultText, 140)}` : ""}`
        : resultText
          ? oneLine(resultText, 160)
          : "本轮编码执行完成",
      ...(resultText ? { detail: clipText(resultText, MAX_ASSISTANT_SUMMARY_CHARS) } : {}),
      isError,
      ...(sessionId ? { sessionId } : {}),
      ...(usage ? { usage } : {}),
    });
    return {
      structured: true,
      events,
      sessionId,
      usage,
      assistantSummary,
      readableLog: logLines.join("\n"),
    };
  }

  if (type === "error") {
    const msg =
      (typeof rec.message === "string" && rec.message) ||
      (typeof rec.error === "string" && rec.error) ||
      oneLine(JSON.stringify(rec), 160);
    events.push({
      kind: "error",
      summary: oneLine(msg, 160),
      detail: clipText(msg, 1200),
      isError: true,
    });
    logLines.push(`[error] ${msg}`);
    return { structured: true, events, sessionId, readableLog: logLines.join("\n") };
  }

  return { structured: true, events: [], sessionId };
}

function parseCursorStreamRecord(
  rec: Record<string, unknown>,
  cwd: string,
): ParsedStreamLineResult {
  const events: Omit<ManagedCliStructuredEvent, "seq" | "timestamp">[] = [];
  const type = String(rec.type || "");
  const sessionIdRaw = rec.session_id ?? rec.sessionId ?? rec.chat_id ?? rec.chatId;
  const sessionId =
    typeof sessionIdRaw === "string" && sessionIdRaw.trim() ? sessionIdRaw.trim() : undefined;
  const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;
  const usage = parseUsage(rec);
  let assistantSummary: string | undefined;
  const logLines: string[] = [];

  if (type === "system") {
    const subtype = String(rec.subtype || "");
    if (subtype === "init") {
      events.push({
        kind: "session_init",
        summary: model ? `Cursor 会话已建立（${model}）` : "Cursor CLI 会话已建立",
        ...(sessionId ? { sessionId } : {}),
        ...(model ? { model } : {}),
      });
      logLines.push(`[init] session=${sessionId || "-"}${model ? ` model=${model}` : ""}`);
    }
    return { structured: true, events, sessionId, model, readableLog: logLines.join("\n") };
  }

  if (type === "thinking") {
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (text && rec.subtype !== "delta") {
      events.push({
        kind: "thinking",
        summary: oneLine(text, 120),
        detail: clipText(text, 1200),
      });
    }
    return { structured: true, events, sessionId };
  }

  if (type === "tool_call") {
    const subtype = String(rec.subtype || "");
    const callId = typeof rec.call_id === "string" ? rec.call_id : undefined;
    const payload =
      rec.tool_call && typeof rec.tool_call === "object"
        ? (rec.tool_call as Record<string, unknown>)
        : {};
    const toolKey = Object.keys(payload)[0] || "";
    const toolName = toolKey ? prettyCursorToolName(toolKey) : String(rec.name || "Tool");
    const body =
      toolKey && payload[toolKey] && typeof payload[toolKey] === "object"
        ? (payload[toolKey] as Record<string, unknown>)
        : payload;

    if (subtype === "completed") {
      const resultObj =
        body.result && typeof body.result === "object"
          ? (body.result as Record<string, unknown>)
          : undefined;
      const isError = Boolean(resultObj?.error || resultObj?.rejected || rec.is_error);
      const rawText = extractTextFromContent(resultObj?.error ?? resultObj?.success ?? resultObj);
      const preview = oneLine(rawText, 140);
      events.push({
        kind: "tool_result",
        summary: isError
          ? `${toolName} 失败${preview ? `：${preview}` : ""}`
          : `${toolName} 完成${preview ? `：${preview}` : ""}`,
        ...(rawText ? { detail: clipText(rawText, 1200) } : {}),
        toolName,
        ...(callId ? { toolId: callId } : {}),
        isError,
      });
    } else {
      const hint = extractFileOrCommandHint(body.args ?? body, cwd);
      const summary = hint.detail ? `${toolName} · ${hint.detail}` : `调用工具 ${toolName}`;
      events.push({
        kind: "tool_use",
        summary: oneLine(summary, 160),
        toolName,
        ...(callId ? { toolId: callId } : {}),
        ...(hint.filePath ? { filePath: hint.filePath } : {}),
        ...(hint.detail ? { detail: hint.detail } : {}),
      });
      logLines.push(`[tool] ${summary}`);
    }
    return { structured: true, events, sessionId, readableLog: logLines.join("\n") };
  }

  if (type === "assistant") {
    const message =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : rec;
    const text = extractTextFromContent(message.content ?? message.text).trim();
    if (text) {
      assistantSummary = clipText(text, MAX_ASSISTANT_SUMMARY_CHARS);
      events.push({
        kind: "assistant_text",
        summary: oneLine(text, 160),
        detail: clipText(text, MAX_ASSISTANT_SUMMARY_CHARS),
      });
      logLines.push(text);
    }
    return {
      structured: true,
      events,
      sessionId,
      assistantSummary,
      readableLog: logLines.join("\n"),
    };
  }

  if (type === "result") {
    const isError = Boolean(rec.is_error) || String(rec.subtype || "").includes("error");
    const resultText = typeof rec.result === "string" ? rec.result.trim() : "";
    if (resultText) {
      assistantSummary = clipText(resultText, MAX_ASSISTANT_SUMMARY_CHARS);
      logLines.push(resultText);
    }
    events.push({
      kind: isError ? "error" : "result",
      summary: isError
        ? `执行失败${resultText ? `：${oneLine(resultText, 140)}` : ""}`
        : resultText
          ? oneLine(resultText, 160)
          : "本轮编码执行完成",
      ...(resultText ? { detail: clipText(resultText, MAX_ASSISTANT_SUMMARY_CHARS) } : {}),
      isError,
      ...(sessionId ? { sessionId } : {}),
      ...(usage ? { usage } : {}),
    });
    return {
      structured: true,
      events,
      sessionId,
      usage,
      assistantSummary,
      readableLog: logLines.join("\n"),
    };
  }

  if (type === "error") {
    const msg =
      (typeof rec.message === "string" && rec.message) ||
      (typeof rec.error === "string" && rec.error) ||
      oneLine(JSON.stringify(rec), 160);
    events.push({
      kind: "error",
      summary: oneLine(msg, 160),
      detail: clipText(msg, 1200),
      isError: true,
    });
    logLines.push(`[error] ${msg}`);
    return { structured: true, events, sessionId, readableLog: logLines.join("\n") };
  }

  return { structured: true, events: [], sessionId };
}

/**
 * 解析单行 Tier 1 NDJSON 输出；非 JSON 行返回 `structured: false`，交由调用方作为纯文本日志保留。
 */
export function parseTier1StreamLine(
  tool: ManagedCliTool,
  line: string,
  cwd: string,
): ParsedStreamLineResult {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) {
    return { structured: false, events: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { structured: false, events: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { structured: false, events: [] };
  }
  const rec = parsed as Record<string, unknown>;
  if (tool === "claudecode-cli" || tool === "grok-cli") {
    return parseClaudeStreamRecord(rec, cwd);
  }
  if (tool === "cursor-cli") {
    return parseCursorStreamRecord(rec, cwd);
  }
  return { structured: false, events: [] };
}

/**
 * 行缓冲器：处理 stdout 跨 chunk 拆分的半截 NDJSON 行，并在流结束时 flush 尾行。
 */
export class NdjsonLineBuffer {
  private pending = "";

  push(chunk: string): string[] {
    if (!chunk) return [];
    this.pending += chunk;
    const lines = this.pending.split(/\r?\n/);
    this.pending = lines.pop() ?? "";
    return lines;
  }

  flush(): string[] {
    if (!this.pending) return [];
    const last = this.pending;
    this.pending = "";
    return [last];
  }
}
