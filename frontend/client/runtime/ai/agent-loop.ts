import { estimateTokens } from "./context-usage.ts";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";
import {
  completeChat,
  streamChatCompletion,
  type AiSettings,
  type ChatMessage,
  type ChatToolCall,
  type LlmWireRequest,
  type LlmWireResponse,
} from "./llm-client.ts";
import { summarizeToolResult, systemHash, type TraceDraft } from "./trace.ts";

export type AgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 可选，覆盖单条工具返回字符上限（例如多仓聚合工具需要更高上限）。 */
  maxOutputChars?: number;
  /** 可选，显式声明工具所在源码位置，便于透视台精确溯源。 */
  source?: AgentXRaySource;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
};

function resolveLoopToolSource(toolName: string, tool?: AgentTool): AgentXRaySource {
  if (tool?.source) return tool.source;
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
  if (toolName === "list_tree" || toolName === "read_file") {
    return {
      file: "frontend/client/skills/shared-tools/repo-fs-tools.ts",
      fn: `createRepoFsTools → ${toolName}`,
    };
  }
  return { file: "frontend/client/runtime/ai/agent-loop.ts", fn: `runAgentLoop → ${toolName}` };
}

export type LoopStop = "rounds" | "tokens" | "timeout";

export type LoopBudget = {
  /** 已消耗的估算或实测 token。网关返回 usage 时用 usage，否则使用统一 BPE 估算。 */
  tokens: number;
  deadline: number;
  toolRounds: number;
  maxTokens?: number;
  maxToolRounds?: number;
  /** 可选，距 deadline 剩余不足该毫秒数且已有工具证据时，提前进入无工具最终收口。 */
  reserveMs?: number;
};

export type AgentLoopStepEvent =
  | { kind: "thinking"; content: string }
  | {
      kind: "tool_start";
      name: string;
      args: Record<string, unknown>;
    }
  | {
      kind: "tool_done";
      name: string;
      args: Record<string, unknown>;
      result: unknown;
      summary: string;
      durationMs: number;
      error?: string;
    };

/** 一次审查里成功取数的上限。参数被拒绝的调用不计入。多仓库 Staging 比对需要多次 list_range_commits。 */
export const MAX_TOOL_ROUNDS = 200;
/** 同一仓库参数错误的次数。达到后不再提供工具，要求按已有输入作答。 */
export const MAX_TOOL_FAILURES = 6;
/** 一次审查的 token 预算。超出后停止，不继续请求网关。 */
export const MAX_TOKENS = 80_000;
/** 一次审查的墙钟上限，毫秒。 */
export const MAX_DURATION_MS = 300_000;
/** 子循环单条工具返回的字符上限，超限时包装为合法 JSON，避免截断破坏结构（P-01）。 */
export const MAX_LOOP_TOOL_OUTPUT_CHARS = 10_000;

export function serializeLoopToolOutput(
  result: unknown,
  limit = MAX_LOOP_TOOL_OUTPUT_CHARS,
): string {
  const raw = JSON.stringify(result);
  if (raw.length <= limit) return raw;
  const overhead = 280;
  const previewLen = Math.max(200, limit - overhead);
  return JSON.stringify({
    truncated: true,
    original_chars: raw.length,
    hint: "工具返回结果过长已截断。请缩小查询条件（如指定 repos、path_prefix、extensions 或更小行范围）后重试。",
    preview: raw.slice(0, previewLen),
  });
}

function toolSchema(tools: AgentTool[]) {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

function assistantMessage(content: string, toolCalls: ChatToolCall[]): ChatMessage {
  return {
    role: "assistant",
    content,
    tool_calls: toolCalls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}

export async function runAgentLoop(options: {
  settings: AiSettings;
  system: string;
  user: string;
  tools: AgentTool[];
  budget: LoopBudget;
  trace: (step: TraceDraft) => void;
  recorder?: FlightRecorder;
  agentMeta?: { agentId: string; parentAgentId?: string; wave?: number };
  onStep?: (event: AgentLoopStepEvent) => void;
  onContentDelta?: (delta: string) => void;
  streamResponses?: boolean;
  signal?: AbortSignal;
}): Promise<{ content: string; stop?: LoopStop; graceful?: boolean }> {
  const maxTokens = options.budget.maxTokens ?? MAX_TOKENS;
  const maxToolRounds = options.budget.maxToolRounds ?? MAX_TOOL_ROUNDS;
  const reserveMs = Math.max(0, options.budget.reserveMs ?? 0);
  const recorder = options.recorder;
  const agentId = options.agentMeta?.agentId || "loop";
  const parentAgentId = options.agentMeta?.parentAgentId;
  const wave = options.agentMeta?.wave;
  const agentBase = {
    agentId,
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(wave === undefined ? {} : { wave }),
  };
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];
  const schemas = toolSchema(options.tools);
  options.budget.tokens += estimateTokens(options.system) + estimateTokens(options.user);
  options.trace({
    type: "prompt",
    model: options.settings.model,
    system: options.system,
    user: options.user,
    tokensIn: options.budget.tokens,
    systemHash: systemHash(options.system),
  });
  recorder?.emit({
    ...agentBase,
    source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
    kind: "agent_start",
    title: `启动隔离循环 Agent（${agentId}）`,
    data: {
      model: options.settings.model,
      baseUrl: options.settings.baseUrl,
      maxTokens,
      maxToolRounds,
      maxToolFailures: MAX_TOOL_FAILURES,
      reserveMs,
      deadline: new Date(options.budget.deadline).toISOString(),
      streamResponses: Boolean(options.streamResponses),
      systemHash: systemHash(options.system),
      toolsCount: schemas.length,
      tools: schemas,
    },
  });
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  let content = "";
  let failed = 0;
  let loopRound = 0;

  while (true) {
    if (options.signal?.aborted) throw new Error("任务已取消");
    loopRound += 1;
    const remaining = options.budget.deadline - Date.now();
    const hasToolEvidence = messages.some((item) => item.role === "tool");
    const reserveTriggered =
      reserveMs > 0 && remaining > 0 && remaining <= reserveMs && hasToolEvidence;
    const deadlineReached = remaining <= 0 || reserveTriggered;
    if (remaining <= 0 && !hasToolEvidence) return { content: "", stop: "timeout" };
    const tokenBudgetReached = options.budget.tokens >= maxTokens;
    if (tokenBudgetReached && (content.trim() || !hasToolEvidence)) {
      return { content, stop: "tokens" };
    }
    const roundsReached = options.budget.toolRounds >= maxToolRounds;
    const forceReasons: string[] = [];
    if (failed >= MAX_TOOL_FAILURES) forceReasons.push(`failed>=${MAX_TOOL_FAILURES}`);
    if (roundsReached) forceReasons.push(`toolRounds>=${maxToolRounds}`);
    if (tokenBudgetReached) forceReasons.push(`tokens>=${maxTokens}`);
    if (reserveTriggered) forceReasons.push(`remainingMs<=${reserveMs}(reserveMs)`);
    else if (remaining <= 0) forceReasons.push("deadlineReached");
    const forced = forceReasons.length > 0;
    const forcedSystemPrompt =
      "已达到本轮工具查询、时间或 Token 预算上限。请直接基于以上已获取的真实工具结果与源码证据，按要求的格式输出完整最终答复，不要再调用工具，也不要输出「发起下一波」等过场文案。";
    const requestMessages: ChatMessage[] = forced
      ? [...messages, { role: "system", content: forcedSystemPrompt }]
      : messages;
    const callTimeoutMs = forced ? Math.max(remaining, 120_000) : Math.max(remaining, 60_000);

    recorder?.emit({
      ...agentBase,
      round: loopRound,
      source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
      kind: "budget_tick",
      title: `预算水位 · ${agentId} Round ${loopRound}`,
      data: {
        tokens: options.budget.tokens,
        maxTokens,
        toolRounds: options.budget.toolRounds,
        maxToolRounds,
        remainingMs: remaining,
        reserveMs,
        failed,
        maxFailures: MAX_TOOL_FAILURES,
        forced,
        forceReasons,
      },
    });

    if (forced) {
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "guardrail_event",
        title: `触发预算/预留窗口强制无工具收口（${forceReasons.join(", ")}）`,
        data: {
          rule: "P-15_forced_close",
          forceReasons,
          reserveTriggered,
          remainingMs: remaining,
          callTimeoutMs,
          injectedSystemPrompt: forcedSystemPrompt,
        },
      });
    }

    const onWireRequest = (req: LlmWireRequest) => {
      const reqMessages = Array.isArray(req.body.messages) ? req.body.messages : [];
      const bodyWithoutDupTools: Record<string, unknown> = {
        ...req.body,
        ...(Array.isArray(req.body.tools)
          ? { toolsCount: req.body.tools.length, toolsRef: `${agentId}:agent_start` }
          : { toolsCount: 0 }),
      };
      delete bodyWithoutDupTools.tools;
      const llmFn = forced || options.streamResponses ? "streamChatCompletion" : "completeChat";
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: llmFn },
        kind: "llm_request",
        title: forced
          ? `LLM 请求 · ${agentId} Round ${loopRound}（强制收口无工具）`
          : `LLM 请求 · ${agentId} Round ${loopRound}`,
        data: {
          url: req.url,
          method: req.method,
          headers: req.headers,
          timeoutMs: req.timeoutMs,
          forced,
          forceReasons,
          messageCount: reqMessages.length,
          estimatedPromptTokens: estimateTokens(JSON.stringify(req.body)),
          body: bodyWithoutDupTools,
        },
      });
    };

    const onWireResponse = (res: LlmWireResponse) => {
      const c = res.completion;
      const llmFn = forced || options.streamResponses ? "streamChatCompletion" : "completeChat";
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        durationMs: res.durationMs,
        source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: llmFn },
        kind: "llm_response",
        title: `LLM 响应 · ${agentId} Round ${loopRound}（HTTP ${res.status}）`,
        data: {
          ok: res.ok,
          status: res.status,
          contentType: res.contentType,
          stream: res.stream,
          ...(res.sseChunkCount === undefined ? {} : { sseChunkCount: res.sseChunkCount }),
          ...(res.error ? { error: res.error } : {}),
          ...(res.rawJson === undefined ? {} : { rawJson: res.rawJson }),
          thinking: c?.thinking || "",
          thinkingChars: (c?.thinking || "").length,
          content: c?.content || "",
          contentChars: (c?.content || "").length,
          toolCalls: c?.toolCalls || [],
          ...(c?.finishReason ? { finishReason: c.finishReason } : {}),
          usage: {
            ...(c?.tokensIn === undefined ? {} : { promptTokens: c.tokensIn }),
            ...(c?.tokensOut === undefined ? {} : { completionTokens: c.tokensOut }),
            estimatedCompletionTokens: estimateTokens((c?.thinking || "") + (c?.content || "")),
          },
        },
      });
    };

    let completion;
    if (forced) {
      completion = await streamChatCompletion(options.settings, requestMessages, {
        timeoutMs: callTimeoutMs,
        temperature: 0,
        signal: options.signal,
        onContentDelta: options.onContentDelta,
        onWireRequest,
        onWireResponse,
      });
    } else if (options.streamResponses) {
      // Stream long non-forced final reports safely without leaking short tool-call preambles.
      let pending = "";
      let streamingFinal = false;
      completion = await streamChatCompletion(options.settings, requestMessages, {
        timeoutMs: callTimeoutMs,
        temperature: 0,
        tools: schemas,
        signal: options.signal,
        onWireRequest,
        onWireResponse,
        onContentDelta: options.onContentDelta
          ? (delta) => {
              if (streamingFinal) {
                options.onContentDelta?.(delta);
                return;
              }
              pending += delta;
              const trimmed = pending.trimStart();
              if (trimmed.length >= 220 || /^#{1,4}\s/.test(trimmed)) {
                streamingFinal = true;
                options.onContentDelta?.(trimmed);
                pending = "";
              }
            }
          : undefined,
      });
      if (!completion.toolCalls?.length && pending.trim() && !streamingFinal) {
        options.onContentDelta?.(pending.trimStart());
      }
    } else {
      completion = await completeChat(options.settings, requestMessages, remaining, {
        temperature: 0,
        tools: schemas,
        signal: options.signal,
        onWireRequest,
        onWireResponse,
      });
    }
    options.budget.tokens +=
      completion.tokensIn ?? estimateTokens(JSON.stringify(messages).slice(-4000));
    options.budget.tokens += completion.tokensOut ?? estimateTokens(completion.content);
    content = completion.content;
    if (completion.thinking?.trim()) {
      options.trace({ type: "thinking", content: completion.thinking });
      options.onStep?.({ kind: "thinking", content: completion.thinking });
    }
    if (forced || !completion.toolCalls?.length) {
      if (content.trim()) {
        options.trace({
          type: "response",
          content,
          tokensOut: completion.tokensOut,
          parsed: true,
        });
      }
      if (deadlineReached) {
        return {
          content,
          stop: "timeout",
          ...(reserveTriggered && content.trim() ? { graceful: true } : {}),
        };
      }
      if (tokenBudgetReached) return { content, stop: "tokens" };
      if (!content.trim() && roundsReached) {
        return { content, stop: "rounds" };
      }
      return { content };
    }
    if (content.trim()) {
      options.trace({
        type: "response",
        content,
        tokensOut: completion.tokensOut,
        parsed: false,
      });
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
        kind: "guardrail_event",
        title: "工具轮伴随的过场正文已清零，避免误作终稿",
        data: {
          rule: "P-15_tool_round_preamble_cleared",
          clearedContent: content,
        },
      });
    }
    messages.push(assistantMessage(content, completion.toolCalls));
    // tool_call 轮伴随的文本仅是过场话，绝不能在后续提前结束时被当作最终答复返回。
    content = "";
    const answered = new Map<string, string>();
    for (const call of completion.toolCalls) {
      const key = call.name + "\n" + call.arguments;
      const duplicate = answered.get(key);
      if (duplicate !== undefined) {
        recorder?.emit({
          ...agentBase,
          round: loopRound,
          source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
          kind: "guardrail_event",
          title: `同轮重复调用 ${call.name}，已去重复用结果`,
          data: {
            rule: "P-06_duplicate_tool_call_reused",
            toolCallId: call.id,
            name: call.name,
            rawArguments: call.arguments,
            reusedOutput: duplicate,
          },
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: duplicate });
        continue;
      }
      const started = Date.now();
      let args: Record<string, unknown> = {};
      let result: unknown;
      let errMsg = "";
      const tool = tools.get(call.name);
      try {
        args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        options.onStep?.({ kind: "tool_start", name: call.name, args });
        if (!tool) throw new Error("未知工具");
        result = await tool.execute(args);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : "工具调用失败";
        result = { error: errMsg };
      }
      const rejected = Boolean(result && typeof result === "object" && "error" in result);
      if (rejected) failed += 1;
      else if (options.budget.toolRounds < maxToolRounds) options.budget.toolRounds += 1;
      const summary = summarizeToolResult(result);
      const durationMs = Math.max(1, Date.now() - started);
      options.trace({
        type: "tool",
        name: call.name,
        args,
        result,
        resultSummary: summary,
        durationMs,
      });
      options.onStep?.({
        kind: "tool_done",
        name: call.name,
        args,
        result,
        summary,
        durationMs,
        ...(rejected
          ? { error: errMsg || String((result as { error?: unknown }).error || "") }
          : {}),
      });
      // 单条工具结果超限时包装为合法 JSON 截断结构，避免残缺 JSON 诱发模型死循环（P-01）。
      const limit = tool?.maxOutputChars ?? MAX_LOOP_TOOL_OUTPUT_CHARS;
      const rawSerialized = JSON.stringify(result);
      const body = serializeLoopToolOutput(result, tool?.maxOutputChars);
      const wasTruncated = rawSerialized.length > limit;
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        durationMs,
        source: resolveLoopToolSource(call.name, tool),
        kind: "tool_execution",
        title: `调用工具 ${call.name}`,
        data: {
          toolCallId: call.id,
          name: call.name,
          rawArguments: call.arguments,
          args,
          rawResult: result,
          rawChars: rawSerialized.length,
          modelVisibleContent: body,
          modelVisibleChars: body.length,
          truncated: wasTruncated,
          rejected,
          summary,
          ...(rejected
            ? { error: errMsg || String((result as { error?: unknown }).error || "") }
            : {}),
        },
      });
      if (wasTruncated) {
        recorder?.emit({
          ...agentBase,
          round: loopRound,
          source: {
            file: "frontend/client/runtime/ai/agent-loop.ts",
            fn: "serializeLoopToolOutput",
          },
          kind: "guardrail_event",
          title: `子循环工具 ${call.name} 返回超 ${limit} 字符，已包装为合法 JSON 截断对象`,
          data: {
            rule: "P-01_loop_tool_output_truncation",
            toolName: call.name,
            originalChars: rawSerialized.length,
            limitChars: limit,
            rawResult: result,
            modelVisibleContent: body,
          },
        });
      }
      answered.set(key, body);
      messages.push({ role: "tool", tool_call_id: call.id, content: body });
    }
  }
}
