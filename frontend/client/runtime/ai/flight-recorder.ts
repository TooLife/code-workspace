import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 本机透视档案默认保留上限（FIFO 自动清理超出上限的最旧档案）。 */
export const MAX_XRAY_RUNS = 500;
/** 单次档案低于该体积时整包内联返回；超过时保留全部事件清单，仅超大单条正文按需拉取全量字节。 */
export const INLINE_RUN_MAX_BYTES = 2 * 1024 * 1024;
/** 大文件模式下单条事件正文超过该字节数时标记 deferred，展开即拉取 100% 原始字节。 */
export const OVERSIZED_EVENT_BYTES = 64 * 1024;

export type AgentXRayRunKind = "chat" | "skill" | "action" | "legacy_trace";
export type AgentXRayRunStatus = "running" | "succeeded" | "failed" | "cancelled";

export type AgentXRayEventKind =
  | "run_start"
  | "context_assembled"
  | "agent_start"
  | "llm_request"
  | "llm_response"
  | "tool_execution"
  | "guardrail_event"
  | "budget_tick"
  | "subagent_lifecycle"
  | "evidence_ledger"
  | "action_execution"
  | "run_end";

export type AgentXRaySource = {
  file: string;
  fn: string;
};

export type AgentXRayEvent = {
  seq: number;
  ts: string;
  runId: string;
  agentId: string;
  parentAgentId?: string;
  wave?: number;
  round?: number;
  durationMs?: number;
  source?: AgentXRaySource;
  kind: AgentXRayEventKind;
  title: string;
  data: Record<string, unknown>;
};

export type AgentXRayEventDraft = Omit<AgentXRayEvent, "seq" | "ts" | "runId">;

export type AgentXRayRunStats = {
  llmCalls: number;
  toolCalls: number;
  guardrails: number;
  subAgents: number;
  promptTokens: number;
  completionTokens: number;
};

export type AgentXRayRunSummary = {
  runId: string;
  source: "recorder" | "legacy_trace";
  kind: AgentXRayRunKind;
  sessionId: string;
  messageId?: string;
  actionCardId?: string;
  skillId?: string;
  userPrompt: string;
  model: string;
  status: AgentXRayRunStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  eventCount: number;
  totalBytes: number;
  stats: AgentXRayRunStats;
  filePath: string;
  error?: string;
};

export type AgentXRayEventEnvelope = AgentXRayEvent & {
  deferred?: boolean;
  payloadBytes?: number;
};

export type AgentXRayRunDetail = {
  run: AgentXRayRunSummary;
  events: AgentXRayEventEnvelope[];
};

export type AgentXRayStreamMessage =
  { type: "event"; event: AgentXRayEvent } | { type: "done"; run: AgentXRayRunSummary };

export type FlightRecorder = {
  readonly runId: string;
  readonly filePath: string;
  emit: (draft: AgentXRayEventDraft) => AgentXRayEvent | null;
  bindMessage: (messageId: string) => void;
  updateMeta: (
    patch: Partial<Pick<AgentXRayRunSummary, "skillId" | "actionCardId" | "model">>,
  ) => void;
  finish: (status: Exclude<AgentXRayRunStatus, "running">, error?: string) => AgentXRayRunSummary;
  summary: () => AgentXRayRunSummary;
};

type RunsIndexFile = {
  version: 1;
  runs: AgentXRayRunSummary[];
};

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const activeRuns = new Map<string, AgentXRayRunSummary>();
const runListeners = new Map<string, Set<(msg: AgentXRayStreamMessage) => void>>();

function secureMode(target: string, mode: number) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(target, mode);
  } catch {
    // ignore unsupported filesystem mode
  }
}

function safeSegment(raw: string, fallback = "_standalone"): string {
  const cleaned = (raw || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.slice(0, 96);
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function agentRunsDirectory(home: string): string {
  return path.join(home, "agent-runs");
}

function indexFilePath(home: string): string {
  return path.join(agentRunsDirectory(home), "index.json");
}

function readIndex(home: string): RunsIndexFile {
  const file = indexFilePath(home);
  if (!fs.existsSync(file)) return { version: 1, runs: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RunsIndexFile>;
    const runs = Array.isArray(parsed.runs) ? parsed.runs : [];
    return { version: 1, runs };
  } catch {
    return { version: 1, runs: [] };
  }
}

function writeIndex(home: string, index: RunsIndexFile) {
  const dir = agentRunsDirectory(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  secureMode(dir, 0o700);
  const file = indexFilePath(home);
  const tmp = file + "." + process.pid + "." + randomUUID().slice(0, 8) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { mode: 0o600 });
  secureMode(tmp, 0o600);
  fs.renameSync(tmp, file);
  secureMode(file, 0o600);
}

function upsertIndexRun(home: string, summary: AgentXRayRunSummary, maxRuns: number) {
  const index = readIndex(home);
  const next = index.runs.filter((item) => item.runId !== summary.runId);
  next.unshift({ ...summary, stats: { ...summary.stats } });
  if (next.length > maxRuns) {
    const removed = next.splice(maxRuns);
    for (const stale of removed) {
      try {
        if (stale.filePath && fs.existsSync(stale.filePath)) {
          fs.unlinkSync(stale.filePath);
          const parent = path.dirname(stale.filePath);
          if (
            parent !== agentRunsDirectory(home) &&
            fs.existsSync(parent) &&
            fs.readdirSync(parent).length === 0
          ) {
            fs.rmdirSync(parent);
          }
        }
      } catch {
        // best-effort FIFO cleanup
      }
    }
  }
  writeIndex(home, { version: 1, runs: next });
}

function broadcast(runId: string, msg: AgentXRayStreamMessage) {
  const set = runListeners.get(runId);
  if (!set || set.size === 0) return;
  for (const listener of [...set]) {
    try {
      listener(msg);
    } catch {
      // isolate subscriber errors
    }
  }
}

export function subscribeAgentXRayRun(
  runId: string,
  listener: (msg: AgentXRayStreamMessage) => void,
): () => void {
  const set = runListeners.get(runId) ?? new Set<(msg: AgentXRayStreamMessage) => void>();
  set.add(listener);
  runListeners.set(runId, set);
  return () => {
    const current = runListeners.get(runId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) runListeners.delete(runId);
  };
}

export function isAgentXRayRunActive(runId: string): boolean {
  return activeRuns.has(runId);
}

/**
 * Creates a full-fidelity, zero-truncation local FlightRecorder for a single Agent run.
 * Every write is fault-isolated so disk issues never disrupt normal Chat or Skill execution.
 */
export function createFlightRecorder(options: {
  home: string;
  sessionId: string;
  kind: Exclude<AgentXRayRunKind, "legacy_trace">;
  userPrompt: string;
  model: string;
  skillId?: string;
  actionCardId?: string;
  messageId?: string;
  source?: AgentXRaySource;
  maxRuns?: number;
}): FlightRecorder {
  const runId = randomUUID();
  const maxRuns = Math.max(1, options.maxRuns ?? MAX_XRAY_RUNS);
  const sessionFolder = safeSegment(options.sessionId, "_standalone");
  const runDir = path.join(agentRunsDirectory(options.home), sessionFolder);
  const filePath = path.join(runDir, `${runId}.jsonl`);
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const summary: AgentXRayRunSummary = {
    runId,
    source: "recorder",
    kind: options.kind,
    sessionId: options.sessionId,
    ...(options.messageId ? { messageId: options.messageId } : {}),
    ...(options.actionCardId ? { actionCardId: options.actionCardId } : {}),
    ...(options.skillId ? { skillId: options.skillId } : {}),
    userPrompt: options.userPrompt,
    model: options.model,
    status: "running",
    startedAt,
    eventCount: 0,
    totalBytes: 0,
    stats: {
      llmCalls: 0,
      toolCalls: 0,
      guardrails: 0,
      subAgents: 0,
      promptTokens: 0,
      completionTokens: 0,
    },
    filePath,
  };

  let seq = 0;
  let finished = false;
  const seenSubAgents = new Set<string>();

  try {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    secureMode(agentRunsDirectory(options.home), 0o700);
    secureMode(runDir, 0o700);
    fs.writeFileSync(filePath, "", { mode: 0o600 });
    secureMode(filePath, 0o600);
    activeRuns.set(runId, summary);
    upsertIndexRun(options.home, summary, maxRuns);
  } catch {
    // disk initialization failure must not break agent turn
  }

  const emit = (draft: AgentXRayEventDraft): AgentXRayEvent | null => {
    try {
      seq += 1;
      const event: AgentXRayEvent = {
        seq,
        ts: new Date().toISOString(),
        runId,
        ...draft,
      };
      const line = JSON.stringify(event) + "\n";
      const bytes = Buffer.byteLength(line, "utf8");
      fs.appendFileSync(filePath, line, "utf8");
      summary.eventCount = seq;
      summary.totalBytes += bytes;

      if (event.kind === "llm_response") {
        summary.stats.llmCalls += 1;
        const usage = event.data.usage as
          { promptTokens?: number; completionTokens?: number } | undefined;
        if (typeof usage?.promptTokens === "number" && Number.isFinite(usage.promptTokens)) {
          summary.stats.promptTokens += usage.promptTokens;
        }
        if (
          typeof usage?.completionTokens === "number" &&
          Number.isFinite(usage.completionTokens)
        ) {
          summary.stats.completionTokens += usage.completionTokens;
        }
      } else if (event.kind === "tool_execution") {
        summary.stats.toolCalls += 1;
      } else if (event.kind === "guardrail_event") {
        summary.stats.guardrails += 1;
      } else if (event.kind === "subagent_lifecycle") {
        if (event.agentId && !seenSubAgents.has(event.agentId)) {
          seenSubAgents.add(event.agentId);
          summary.stats.subAgents = seenSubAgents.size;
        }
      } else if (
        event.kind === "agent_start" &&
        event.parentAgentId &&
        !seenSubAgents.has(event.agentId)
      ) {
        seenSubAgents.add(event.agentId);
        summary.stats.subAgents = seenSubAgents.size;
      }

      broadcast(runId, { type: "event", event });
      return event;
    } catch {
      return null;
    }
  };

  const runSource: AgentXRaySource = options.source ?? {
    file: "frontend/client/runtime/ai/flight-recorder.ts",
    fn: "createFlightRecorder",
  };

  emit({
    agentId: "system",
    source: runSource,
    kind: "run_start",
    title: options.skillId ? `启动 Skill /${options.skillId}` : "启动 Agent 对话回合",
    data: {
      kind: options.kind,
      sessionId: options.sessionId,
      ...(options.skillId ? { skillId: options.skillId } : {}),
      ...(options.actionCardId ? { actionCardId: options.actionCardId } : {}),
      model: options.model,
      userPrompt: options.userPrompt,
      filePath,
    },
  });

  const bindMessage = (messageId: string) => {
    if (!messageId) return;
    summary.messageId = messageId;
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // best-effort index persistence
    }
  };

  const updateMeta = (
    patch: Partial<Pick<AgentXRayRunSummary, "skillId" | "actionCardId" | "model">>,
  ) => {
    if (patch.skillId !== undefined) summary.skillId = patch.skillId;
    if (patch.actionCardId !== undefined) summary.actionCardId = patch.actionCardId;
    if (patch.model !== undefined) summary.model = patch.model;
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // best-effort
    }
  };

  const finish = (
    status: Exclude<AgentXRayRunStatus, "running">,
    error?: string,
  ): AgentXRayRunSummary => {
    if (finished) return { ...summary, stats: { ...summary.stats } };
    finished = true;
    const finishedMs = Date.now();
    summary.status = status;
    summary.finishedAt = new Date(finishedMs).toISOString();
    summary.durationMs = Math.max(1, finishedMs - startedMs);
    if (error) summary.error = error;

    emit({
      agentId: "system",
      source: runSource,
      kind: "run_end",
      durationMs: summary.durationMs,
      title:
        status === "succeeded"
          ? "Agent 运行完成"
          : status === "cancelled"
            ? "Agent 运行已取消"
            : "Agent 运行失败",
      data: {
        status,
        durationMs: summary.durationMs,
        stats: { ...summary.stats },
        ...(error ? { error } : {}),
      },
    });

    activeRuns.delete(runId);
    try {
      upsertIndexRun(options.home, summary, maxRuns);
    } catch {
      // best-effort index persistence
    }
    const snapshot = { ...summary, stats: { ...summary.stats } };
    broadcast(runId, { type: "done", run: snapshot });
    runListeners.delete(runId);
    return snapshot;
  };

  return {
    runId,
    filePath,
    emit,
    bindMessage,
    updateMeta,
    finish,
    summary: () => ({ ...summary, stats: { ...summary.stats } }),
  };
}

type LegacyTraceLine = {
  seq?: number;
  at?: string;
  type?: "prompt" | "thinking" | "tool" | "response" | "error";
  model?: string;
  system?: string;
  user?: string;
  tokensIn?: number;
  systemHash?: string;
  content?: string;
  name?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  resultSummary?: string;
  durationMs?: number;
  tokensOut?: number;
  parsed?: boolean;
  message?: string;
};

function parseLegacyPromptMeta(userRaw: string): {
  agentId: string;
  question?: string;
  repoAlias?: string;
} {
  try {
    const parsed = JSON.parse(userRaw) as {
      question?: string;
      repo?: { alias?: string };
      versionName?: string;
    };
    if (typeof parsed.question === "string") {
      return { agentId: "coordinator", question: parsed.question };
    }
    if (parsed.repo?.alias) {
      return { agentId: `worker:${parsed.repo.alias}`, repoAlias: parsed.repo.alias };
    }
    if (parsed.versionName) {
      return { agentId: "coordinator", question: `版本审查 ${parsed.versionName}` };
    }
  } catch {
    // non-json prompt
  }
  return { agentId: "coordinator" };
}

function resolveLegacyToolSource(toolName: string): AgentXRaySource {
  if (toolName === "analyze_repos") {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "createAnalyzeReposBatchTool",
    };
  }
  if (
    toolName === "list_repos" ||
    toolName === "search_code" ||
    toolName === "find_contracts" ||
    toolName === "read_code_slice" ||
    toolName === "find_files"
  ) {
    return {
      file: "frontend/client/skills/shared-tools/code-search-tools.ts",
      fn: toolName,
    };
  }
  if (
    toolName === "compare_staging" ||
    toolName === "list_range_commits" ||
    toolName === "diff_file_list" ||
    toolName === "show_commit_meta" ||
    toolName === "list_script_candidates" ||
    toolName === "show_file_diff"
  ) {
    return {
      file: "frontend/client/skills/shared-tools/review-tools.ts",
      fn: toolName,
    };
  }
  return {
    file: "frontend/client/runtime/ai/agent-loop.ts",
    fn: `runAgentLoop → ${toolName}`,
  };
}

function resolveLegacySkillSource(skillId: string, isWorker: boolean): AgentXRaySource {
  if (isWorker) {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "runSingleRepoWorker",
    };
  }
  if (skillId === "code-search") {
    return {
      file: "frontend/client/skills/builtin/code-search/skill.ts",
      fn: "codeSearchSkillHandler.executeFromChat",
    };
  }
  if (skillId === "staging-review") {
    return {
      file: "frontend/client/skills/builtin/staging-review/skill.ts",
      fn: "reviewSnapshot",
    };
  }
  if (skillId === "branch-review") {
    return {
      file: "frontend/client/skills/builtin/branch-review/skill.ts",
      fn: "runBranchReview",
    };
  }
  return { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
}

function parseLegacyTraceFile(
  runId: string,
  skillId: string,
  filePath: string,
): { run: AgentXRayRunSummary; events: AgentXRayEvent[] } | null {
  if (!fs.existsSync(filePath)) return null;
  let raw = "";
  let totalBytes = 0;
  try {
    const stat = fs.statSync(filePath);
    totalBytes = stat.size;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events: AgentXRayEvent[] = [];
  const stats: AgentXRayRunStats = {
    llmCalls: 0,
    toolCalls: 0,
    guardrails: 0,
    subAgents: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
  let model = "";
  let userPrompt = `历史轨迹 /${skillId}`;
  let startedAt = "";
  let finishedAt = "";
  let currentAgent = "coordinator";
  const subAgents = new Set<string>();
  let hasError = false;
  let lastError = "";

  for (const [idx, line] of lines.entries()) {
    let entry: LegacyTraceLine;
    try {
      entry = JSON.parse(line) as LegacyTraceLine;
    } catch {
      continue;
    }
    const seq = typeof entry.seq === "number" ? entry.seq : idx + 1;
    const ts = entry.at || new Date().toISOString();
    if (!startedAt) startedAt = ts;
    finishedAt = ts;

    if (entry.type === "prompt") {
      if (!model && entry.model) model = entry.model;
      const meta = parseLegacyPromptMeta(entry.user || "");
      currentAgent = meta.agentId;
      if (meta.question && userPrompt.startsWith("历史轨迹")) {
        userPrompt = meta.question;
      }
      if (meta.repoAlias) {
        subAgents.add(meta.agentId);
        stats.subAgents = subAgents.size;
      }
      if (typeof entry.tokensIn === "number") stats.promptTokens += entry.tokensIn;
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        ...(meta.repoAlias ? { parentAgentId: "coordinator" } : {}),
        source: resolveLegacySkillSource(skillId, Boolean(meta.repoAlias)),
        kind: "llm_request",
        title: meta.repoAlias
          ? `Sub-Agent 初始 Prompt · ${meta.repoAlias}`
          : "初始 Prompt（旧 Trace）",
        data: {
          legacyType: "prompt",
          model: entry.model || model,
          systemHash: entry.systemHash,
          estimatedPromptTokens: entry.tokensIn,
          body: {
            model: entry.model || model,
            messages: [
              { role: "system", content: entry.system || "" },
              { role: "user", content: entry.user || "" },
            ],
          },
        },
      });
    } else if (entry.type === "thinking") {
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "llm_response",
        title: "模型思考过程（旧 Trace）",
        data: {
          legacyType: "thinking",
          thinking: entry.content || "",
          thinkingChars: (entry.content || "").length,
        },
      });
    } else if (entry.type === "tool") {
      stats.toolCalls += 1;
      const resultText =
        typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result ?? null);
      const truncated =
        resultText.includes("…(已截断)") ||
        Boolean(
          entry.result &&
          typeof entry.result === "object" &&
          (entry.result as { truncated?: unknown }).truncated === true,
        );
      if (truncated) stats.guardrails += 1;
      const toolName = entry.name || "unknown";
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        durationMs: entry.durationMs,
        source: resolveLegacyToolSource(toolName),
        kind: "tool_execution",
        title: `调用工具 ${toolName}`,
        data: {
          legacyType: "tool",
          name: toolName,
          args: entry.args || {},
          rawResult: entry.result,
          summary: entry.resultSummary || "",
          truncated,
        },
      });
    } else if (entry.type === "response") {
      stats.llmCalls += 1;
      if (typeof entry.tokensOut === "number") stats.completionTokens += entry.tokensOut;
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "llm_response",
        title: entry.parsed ? "模型最终/结构化输出（旧 Trace）" : "工具轮过场正文（旧 Trace）",
        data: {
          legacyType: "response",
          parsed: Boolean(entry.parsed),
          content: entry.content || "",
          contentChars: (entry.content || "").length,
          usage: {
            ...(typeof entry.tokensOut === "number" ? { completionTokens: entry.tokensOut } : {}),
          },
        },
      });
    } else if (entry.type === "error") {
      hasError = true;
      lastError = entry.message || "旧轨迹错误";
      events.push({
        seq,
        ts,
        runId,
        agentId: currentAgent,
        source: resolveLegacySkillSource(skillId, false),
        kind: "run_end",
        title: "执行错误（旧 Trace）",
        data: {
          legacyType: "error",
          error: lastError,
        },
      });
    }
  }

  const startMs = startedAt ? Date.parse(startedAt) : Date.now();
  const endMs = finishedAt ? Date.parse(finishedAt) : startMs;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(1, endMs - startMs) : undefined;

  return {
    run: {
      runId,
      source: "legacy_trace",
      kind: "legacy_trace",
      sessionId: "",
      skillId,
      userPrompt,
      model: model || "unknown",
      status: hasError ? "failed" : "succeeded",
      startedAt: startedAt || new Date().toISOString(),
      finishedAt: finishedAt || startedAt || new Date().toISOString(),
      durationMs,
      eventCount: events.length,
      totalBytes,
      stats,
      filePath,
      ...(lastError ? { error: lastError } : {}),
    },
    events,
  };
}

function resolveLegacyRunFile(
  home: string,
  runId: string,
): { skillId: string; filePath: string } | null {
  if (!runId.startsWith("legacy:")) return null;
  const parts = runId.split(":");
  if (parts[1] === "code-search" && parts.length === 3 && SAFE_SEGMENT.test(parts[2] || "")) {
    return {
      skillId: "code-search",
      filePath: path.join(home, "code-search", parts[2]!, "trace.jsonl"),
    };
  }
  if (
    (parts[1] === "staging-review" || parts[1] === "branch-review") &&
    parts.length === 4 &&
    SAFE_SEGMENT.test(parts[2] || "") &&
    SAFE_SEGMENT.test(parts[3] || "")
  ) {
    const fileName = parts[1] === "staging-review" ? "ai-trace.jsonl" : "branch-review-trace.jsonl";
    return {
      skillId: parts[1],
      filePath: path.join(home, "reviews", parts[2]!, parts[3]!, fileName),
    };
  }
  return null;
}

function scanLegacyTraceSummaries(home: string): AgentXRayRunSummary[] {
  const results: AgentXRayRunSummary[] = [];

  const codeSearchDir = path.join(home, "code-search");
  if (fs.existsSync(codeSearchDir)) {
    try {
      for (const entry of fs.readdirSync(codeSearchDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE_SEGMENT.test(entry.name)) continue;
        const file = path.join(codeSearchDir, entry.name, "trace.jsonl");
        const parsed = parseLegacyTraceFile(
          `legacy:code-search:${entry.name}`,
          "code-search",
          file,
        );
        if (parsed) results.push(parsed.run);
      }
    } catch {
      // ignore unreadable legacy dir
    }
  }

  const reviewsDir = path.join(home, "reviews");
  if (fs.existsSync(reviewsDir)) {
    try {
      for (const relEntry of fs.readdirSync(reviewsDir, { withFileTypes: true })) {
        if (!relEntry.isDirectory() || !SAFE_SEGMENT.test(relEntry.name)) continue;
        const relPath = path.join(reviewsDir, relEntry.name);
        for (const runEntry of fs.readdirSync(relPath, { withFileTypes: true })) {
          if (!runEntry.isDirectory() || !SAFE_SEGMENT.test(runEntry.name)) continue;
          const runPath = path.join(relPath, runEntry.name);
          const aiFile = path.join(runPath, "ai-trace.jsonl");
          if (fs.existsSync(aiFile)) {
            const parsed = parseLegacyTraceFile(
              `legacy:staging-review:${relEntry.name}:${runEntry.name}`,
              "staging-review",
              aiFile,
            );
            if (parsed) results.push(parsed.run);
          }
          const branchFile = path.join(runPath, "branch-review-trace.jsonl");
          if (fs.existsSync(branchFile)) {
            const parsed = parseLegacyTraceFile(
              `legacy:branch-review:${relEntry.name}:${runEntry.name}`,
              "branch-review",
              branchFile,
            );
            if (parsed) results.push(parsed.run);
          }
        }
      }
    } catch {
      // ignore unreadable legacy reviews
    }
  }

  return results;
}

export function listAgentXRayRuns(
  home: string,
  options?: { sessionId?: string; includeLegacy?: boolean },
): AgentXRayRunSummary[] {
  const indexed = readIndex(home).runs;
  const byId = new Map<string, AgentXRayRunSummary>();
  for (const item of indexed) {
    byId.set(item.runId, item);
  }
  for (const active of activeRuns.values()) {
    if (isInsideDir(agentRunsDirectory(home), active.filePath)) {
      byId.set(active.runId, { ...active, stats: { ...active.stats } });
    }
  }

  let list = [...byId.values()];
  if (options?.sessionId) {
    list = list.filter((item) => item.sessionId === options.sessionId);
  }
  if (options?.includeLegacy !== false) {
    list = [...list, ...scanLegacyTraceSummaries(home)];
  }
  return list.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

function findRecorderRunSummary(home: string, runId: string): AgentXRayRunSummary | null {
  const active = activeRuns.get(runId);
  if (active && isInsideDir(agentRunsDirectory(home), active.filePath)) {
    return { ...active, stats: { ...active.stats } };
  }
  const index = readIndex(home);
  return index.runs.find((item) => item.runId === runId) ?? null;
}

function readJsonlEvents(filePath: string): AgentXRayEvent[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const events: AgentXRayEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as AgentXRayEvent);
    } catch {
      // skip incomplete trailing line while writing
    }
  }
  return events;
}

function inferRecordedEventSource(
  event: AgentXRayEvent,
  runKind: AgentXRayRunKind,
): AgentXRaySource {
  if (event.kind === "run_start" || event.kind === "run_end") {
    return runKind === "action"
      ? { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/actions/:cardId/execute" }
      : { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/sessions/:id/turns" };
  }
  if (event.kind === "llm_request" || event.kind === "llm_response") {
    return { file: "frontend/client/runtime/ai/llm-client.ts", fn: "completeChat" };
  }
  if (event.kind === "evidence_ledger") {
    return {
      file: "frontend/client/runtime/code-search/evidence.ts",
      fn: "EvidenceLedger.verifyMarkdownCitations",
    };
  }
  if (event.kind === "subagent_lifecycle") {
    return {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "runSingleRepoWorker",
    };
  }
  if (event.kind === "action_execution") {
    const phase = typeof event.data.phase === "string" ? event.data.phase : "";
    if (phase === "resolve_bindings") {
      return {
        file: "frontend/client/agent-action-executor.ts",
        fn: "resolveUpstreamBindingsForTask",
      };
    }
    if (phase === "card_start" || phase === "card_done") {
      return {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/actions/:cardId/execute",
      };
    }
    return { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" };
  }
  if (event.kind === "context_assembled") {
    if (event.agentId === "main") {
      return {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/agent/sessions/:id/turns",
      };
    }
    if (event.agentId === "coordinator") {
      return {
        file: "frontend/client/skills/builtin/code-search/skill.ts",
        fn: "codeSearchSkillHandler.executeFromChat",
      };
    }
    if (event.agentId.startsWith("skill:staging-review")) {
      return {
        file: "frontend/client/skills/builtin/staging-review/skill.ts",
        fn: "reviewSnapshot",
      };
    }
    if (event.agentId.startsWith("skill:branch-review")) {
      return {
        file: "frontend/client/skills/builtin/branch-review/skill.ts",
        fn: "runBranchReview",
      };
    }
    if (event.agentId.startsWith("skill:repo-summary")) {
      return { file: "frontend/client/skills/builtin/repo-summary/skill.ts", fn: "runRepoSummary" };
    }
    if (event.agentId.startsWith("skill:push-plan")) {
      return { file: "frontend/client/skills/builtin/push-plan/skill.ts", fn: "suggestPushPlan" };
    }
    return { file: "frontend/client/agent-routes.ts", fn: "POST /local/agent/sessions/:id/turns" };
  }
  if (event.kind === "tool_execution") {
    const toolName = String(event.data.toolName || event.data.name || "");
    if (event.agentId === "main") {
      if (toolName === "run_skill" || toolName === "load_skill") {
        return { file: "frontend/client/agent-routes.ts", fn: `buildSkillMetaTools.${toolName}` };
      }
      if (toolName === "propose_task_plan") {
        return { file: "frontend/client/agent-task-plan-tool.ts", fn: "createTaskPlanTool" };
      }
      if (toolName.startsWith("propose_update_")) {
        return {
          file: "frontend/client/agent-update-tools.ts",
          fn: `createChatUpdateTools.${toolName}`,
        };
      }
      return {
        file: "frontend/client/agent-tools.ts",
        fn: `createChatAgentTools.${toolName || "execute"}`,
      };
    }
    return resolveLegacyToolSource(toolName);
  }
  if (event.kind === "guardrail_event") {
    const rule = typeof event.data.rule === "string" ? event.data.rule : "";
    if (rule.startsWith("P-01")) {
      return event.agentId === "main"
        ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "truncateToolOutput" }
        : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "serializeToolOutput" };
    }
    if (rule.startsWith("P-16")) {
      return {
        file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
        fn: "createAnalyzeReposBatchTool.execute",
      };
    }
    if (rule.includes("branch_review")) {
      return {
        file: "frontend/client/skills/builtin/branch-review/skill.ts",
        fn: "parseBranchReviewDetailed",
      };
    }
    if (rule.includes("staging_script_changes")) {
      return {
        file: "frontend/client/skills/builtin/staging-review/skill.ts",
        fn: "splitScriptChangesOutput",
      };
    }
    if (rule.includes("repo_summary")) {
      return {
        file: "frontend/client/skills/builtin/repo-summary/skill.ts",
        fn: "mergeRepoSummaryPrior",
      };
    }
    if (rule.includes("push_plan")) {
      return {
        file: "frontend/client/skills/builtin/push-plan/skill.ts",
        fn: "parsePushPlanSuggestion",
      };
    }
    if (rule.startsWith("P-10") || rule.startsWith("P-11")) {
      return { file: "frontend/client/agent-action-executor.ts", fn: "executeTaskPlan" };
    }
    return event.agentId === "main"
      ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" }
      : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
  }
  // agent_start, budget_tick, etc.
  return event.agentId === "main"
    ? { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" }
    : { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" };
}

function wrapEnvelopes(
  events: AgentXRayEvent[],
  totalBytes: number,
  full: boolean,
  runKind: AgentXRayRunKind,
): AgentXRayEventEnvelope[] {
  const shouldDefer = !full && totalBytes > INLINE_RUN_MAX_BYTES;
  return events.map((rawEvent) => {
    const event: AgentXRayEvent = rawEvent.source
      ? rawEvent
      : { ...rawEvent, source: inferRecordedEventSource(rawEvent, runKind) };
    const serialized = JSON.stringify(event.data);
    const payloadBytes = Buffer.byteLength(serialized, "utf8");
    if (shouldDefer && payloadBytes > OVERSIZED_EVENT_BYTES) {
      return {
        ...event,
        deferred: true,
        payloadBytes,
        data: {
          _deferred: true,
          payloadBytes,
          preview: serialized.slice(0, 1200),
        },
      };
    }
    return { ...event, payloadBytes };
  });
}

export function readAgentXRayRun(
  home: string,
  runId: string,
  options?: { full?: boolean },
): AgentXRayRunDetail | null {
  const legacy = resolveLegacyRunFile(home, runId);
  if (legacy) {
    const parsed = parseLegacyTraceFile(runId, legacy.skillId, legacy.filePath);
    if (!parsed) return null;
    return {
      run: parsed.run,
      events: wrapEnvelopes(
        parsed.events,
        parsed.run.totalBytes,
        Boolean(options?.full),
        parsed.run.kind,
      ),
    };
  }

  const summary = findRecorderRunSummary(home, runId);
  if (!summary) return null;
  const events = readJsonlEvents(summary.filePath);
  const totalBytes = fs.existsSync(summary.filePath)
    ? fs.statSync(summary.filePath).size
    : summary.totalBytes;
  const enrichedSummary: AgentXRayRunSummary = {
    ...summary,
    eventCount: events.length,
    totalBytes,
  };
  return {
    run: enrichedSummary,
    events: wrapEnvelopes(events, totalBytes, Boolean(options?.full), summary.kind),
  };
}

export function readAgentXRayEvent(
  home: string,
  runId: string,
  seq: number,
): AgentXRayEvent | null {
  const detail = readAgentXRayRun(home, runId, { full: true });
  if (!detail) return null;
  return detail.events.find((item) => item.seq === seq) ?? null;
}

export function readAgentXRayRawFile(
  home: string,
  runId: string,
): { fileName: string; content: string } | null {
  const legacy = resolveLegacyRunFile(home, runId);
  if (legacy) {
    if (!fs.existsSync(legacy.filePath)) return null;
    return {
      fileName: `${runId.replace(/:/g, "_")}.jsonl`,
      content: fs.readFileSync(legacy.filePath, "utf8"),
    };
  }
  const summary = findRecorderRunSummary(home, runId);
  if (!summary || !fs.existsSync(summary.filePath)) return null;
  return {
    fileName: `agent-run-${summary.runId}.jsonl`,
    content: fs.readFileSync(summary.filePath, "utf8"),
  };
}

export function clearAgentXRayRuns(home: string): { deletedRuns: number } {
  const dir = agentRunsDirectory(home);
  const index = readIndex(home);
  const deletedRuns = index.runs.length;
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { deletedRuns };
}
