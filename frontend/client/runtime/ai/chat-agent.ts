import { CHAT_HISTORY_WINDOW, estimateTokens } from "./context-usage.ts";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";
import {
  streamChatCompletion,
  type AiSettings,
  type ChatMessage,
  type ChatToolCall,
  type LlmWireRequest,
  type LlmWireResponse,
} from "./llm-client.ts";

export type ChatActionIntent =
  | "task_plan"
  | "create_requirement"
  | "create_workspace"
  | "schedule_requirement"
  | "create_repository"
  | "delete_requirement"
  | "delete_workspace"
  | "update_requirement"
  | "update_workspace"
  | "update_release"
  | "update_repository"
  | "save_repo_summary"
  | "save_push_plan"
  | "open_workspace_tool"
  | "archive_release"
  | "send_notification"
  | "manage_repository_group";

export type ChatAgentStep = {
  id: string;
  kind: "thinking" | "tool" | "mcp";
  title: string;
  subtitle: string;
  tool_name?: string;
  server_name?: string;
  duration_ms: number;
  status: "running" | "completed" | "error";
  summary: string;
  detail: string;
};

export type ChatActionProposal = {
  intent: ChatActionIntent;
  title: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
};

export type ChatAgentToolResult = {
  summary: string;
  data: unknown;
  proposal?: ChatActionProposal;
};

export type ChatAgentTool = {
  name: string;
  label: string;
  category: string;
  kind?: "tool" | "mcp";
  serverName?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<ChatAgentToolResult>;
};

export type ChatAgentTurnUsage = {
  last_prompt_tokens?: number;
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  rounds: number;
};

export type ChatStreamEvent =
  | { type: "step_start"; step: ChatAgentStep }
  | { type: "step_update"; step: ChatAgentStep }
  | { type: "step_done"; step: ChatAgentStep }
  | { type: "text_delta"; delta: string }
  | { type: "action_card"; proposal: ChatActionProposal }
  | { type: "usage"; usage: ChatAgentTurnUsage }
  | {
      type: "done";
      content: string;
      steps: ChatAgentStep[];
      proposals: ChatActionProposal[];
      usage: ChatAgentTurnUsage;
    }
  | { type: "error"; message: string };

export const MAX_AGENT_ROUNDS = 30;
const MAX_TOOL_OUTPUT_CHARS = 28_000;
const MAX_TOOL_CALLS_PER_ROUND = 8;

function resolveChatToolSource(toolName: string): AgentXRaySource {
  if (toolName === "run_skill" || toolName === "load_skill") {
    return { file: "frontend/client/agent-routes.ts", fn: `buildSkillMetaTools → ${toolName}` };
  }
  if (toolName === "propose_task_plan") {
    return {
      file: "frontend/client/agent-task-plan-tool.ts",
      fn: "createTaskPlanTool → propose_task_plan",
    };
  }
  if (toolName.startsWith("propose_update_")) {
    return {
      file: "frontend/client/agent-update-tools.ts",
      fn: `createChatUpdateTools → ${toolName}`,
    };
  }
  return { file: "frontend/client/agent-tools.ts", fn: `createChatAgentTools → ${toolName}` };
}

function serializeToolOutput(data: unknown): string {
  const raw = JSON.stringify(data);
  if (raw.length <= MAX_TOOL_OUTPUT_CHARS) return raw;
  return JSON.stringify({
    truncated: true,
    original_chars: raw.length,
    hint: "工具返回结果过长已截断。请使用 release_date、release_name、keyword 或 ids 等筛选参数缩小范围后重新查询，不要凭空猜测编号逐条穷举。",
    preview: raw.slice(0, MAX_TOOL_OUTPUT_CHARS - 400),
  });
}

function toToolSchemas(tools: ChatAgentTool[]) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function assistantToolMessage(content: string, calls: ChatToolCall[]): ChatMessage {
  return {
    role: "assistant",
    content,
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}

function classifyToolStep(
  callName: string,
  tool?: ChatAgentTool,
): { kind: "tool" | "mcp"; serverName: string; toolName: string } {
  if (tool?.kind === "mcp") {
    return {
      kind: "mcp",
      serverName: tool.serverName || tool.category || "MCP",
      toolName: callName,
    };
  }
  const mcpMatch = callName.match(/^mcp__([^_][^:]*)__(.+)$/);
  if (mcpMatch) {
    return { kind: "mcp", serverName: mcpMatch[1], toolName: mcpMatch[2] };
  }
  const colonMatch = callName.match(/^([^:]+)::(.+)$/);
  if (colonMatch) {
    return { kind: "mcp", serverName: colonMatch[1], toolName: colonMatch[2] };
  }
  return { kind: "tool", serverName: "", toolName: callName };
}

function summarizeThinking(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "已完成意图分析";
  return compact.length > 90 ? compact.slice(0, 90) + "…" : compact;
}

export async function runChatAgentTurn(options: {
  settings: AiSettings;
  system: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  userMessage: string;
  tools: ChatAgentTool[];
  signal?: AbortSignal;
  recorder?: FlightRecorder;
  agentId?: string;
  emit: (event: ChatStreamEvent) => void;
}): Promise<{
  content: string;
  steps: ChatAgentStep[];
  proposals: ChatActionProposal[];
  usage: ChatAgentTurnUsage;
}> {
  const agentId = options.agentId || "main";
  const recorder = options.recorder;
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    ...options.history.slice(-CHAT_HISTORY_WINDOW).map((item) => ({
      role: item.role,
      content: item.content,
    })),
    { role: "user", content: options.userMessage },
  ];
  const toolMap = new Map(options.tools.map((tool) => [tool.name, tool]));
  const toolSchemas = toToolSchemas(options.tools);
  recorder?.emit({
    agentId,
    source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
    kind: "agent_start",
    title: `启动主对话 Agent（${options.settings.model}）`,
    data: {
      model: options.settings.model,
      baseUrl: options.settings.baseUrl,
      temperature: 0.2,
      maxRounds: MAX_AGENT_ROUNDS,
      maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
      maxToolOutputChars: MAX_TOOL_OUTPUT_CHARS,
      historyWindow: CHAT_HISTORY_WINDOW,
      toolsCount: toolSchemas.length,
      tools: toolSchemas,
    },
  });
  const steps: ChatAgentStep[] = [];
  const proposals: ChatActionProposal[] = [];
  let seq = 0;
  let fullContent = "";
  let rounds = 0;
  let lastPromptTokens: number | undefined;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let hasPromptTokens = false;
  let hasCompletionTokens = false;

  const recordUsage = (tokensIn?: number, tokensOut?: number) => {
    rounds += 1;
    if (typeof tokensIn === "number" && Number.isFinite(tokensIn) && tokensIn > 0) {
      lastPromptTokens = tokensIn;
      totalPromptTokens += tokensIn;
      hasPromptTokens = true;
    }
    if (typeof tokensOut === "number" && Number.isFinite(tokensOut) && tokensOut > 0) {
      totalCompletionTokens += tokensOut;
      hasCompletionTokens = true;
    }
    options.emit({ type: "usage", usage: buildUsage() });
  };

  const buildUsage = (): ChatAgentTurnUsage => ({
    rounds,
    ...(lastPromptTokens === undefined ? {} : { last_prompt_tokens: lastPromptTokens }),
    ...(hasPromptTokens ? { total_prompt_tokens: totalPromptTokens } : {}),
    ...(hasCompletionTokens ? { total_completion_tokens: totalCompletionTokens } : {}),
  });

  for (let round = 0; round < MAX_AGENT_ROUNDS; round += 1) {
    let thinkingStep: ChatAgentStep | null = null;
    let thinkingStarted = 0;
    let lastThinkingEmit = 0;
    let roundContent = "";

    const finishThinking = () => {
      if (!thinkingStep || thinkingStep.status !== "running") return;
      thinkingStep = {
        ...thinkingStep,
        duration_ms: Math.max(1, Date.now() - thinkingStarted),
        status: "completed",
        summary: summarizeThinking(thinkingStep.detail),
      };
      steps[steps.findIndex((item) => item.id === thinkingStep!.id)] = thinkingStep;
      options.emit({ type: "step_done", step: thinkingStep });
    };

    const forceAnswer = round === MAX_AGENT_ROUNDS - 1;
    const forcedSystemPrompt =
      "已达到本轮工具查询上限。请直接基于以上已获取的真实工具结果，用简体中文向用户给出清晰、完整的最终答复，不要再调用工具，也不要输出「继续查询」等未完成文案。";
    const requestMessages: ChatMessage[] = forceAnswer
      ? [...messages, { role: "system", content: forcedSystemPrompt }]
      : messages;
    if (forceAnswer) {
      recorder?.emit({
        agentId,
        round: round + 1,
        source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
        kind: "guardrail_event",
        title: "触达主对话最大轮次，摘除工具强制总结",
        data: {
          rule: "P-06_max_rounds_forced_answer",
          round: round + 1,
          maxRounds: MAX_AGENT_ROUNDS,
          injectedSystemPrompt: forcedSystemPrompt,
        },
      });
    }
    const roundNumber = round + 1;
    const emitWireRequest = (
      req: LlmWireRequest,
      extraMeta: { round: number; forceAnswer: boolean; synthesis?: boolean },
    ) => {
      const reqMessages = Array.isArray(req.body.messages) ? req.body.messages : [];
      const bodyWithoutDupTools: Record<string, unknown> = {
        ...req.body,
        ...(Array.isArray(req.body.tools)
          ? { toolsCount: req.body.tools.length, toolsRef: `${agentId}:agent_start` }
          : { toolsCount: 0 }),
      };
      delete bodyWithoutDupTools.tools;
      recorder?.emit({
        agentId,
        round: extraMeta.round,
        source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: "streamChatCompletion" },
        kind: "llm_request",
        title: extraMeta.synthesis
          ? "LLM 请求 · 空回复兜底合成（无工具）"
          : extraMeta.forceAnswer
            ? `LLM 请求 · Round ${extraMeta.round}（强制总结无工具）`
            : `LLM 请求 · Round ${extraMeta.round}`,
        data: {
          url: req.url,
          method: req.method,
          headers: req.headers,
          timeoutMs: req.timeoutMs,
          forceAnswer: extraMeta.forceAnswer,
          ...(extraMeta.synthesis ? { synthesis: true } : {}),
          messageCount: reqMessages.length,
          estimatedPromptTokens: estimateTokens(JSON.stringify(req.body)),
          body: bodyWithoutDupTools,
        },
      });
    };
    const emitWireResponse = (
      res: LlmWireResponse,
      extraMeta: { round: number; synthesis?: boolean },
    ) => {
      const c = res.completion;
      recorder?.emit({
        agentId,
        round: extraMeta.round,
        durationMs: res.durationMs,
        source: { file: "frontend/client/runtime/ai/llm-client.ts", fn: "streamChatCompletion" },
        kind: "llm_response",
        title: extraMeta.synthesis
          ? `LLM 响应 · 空回复兜底合成（HTTP ${res.status}）`
          : `LLM 响应 · Round ${extraMeta.round}（HTTP ${res.status}）`,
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

    const completion = await streamChatCompletion(options.settings, requestMessages, {
      signal: options.signal,
      temperature: 0.2,
      tools: forceAnswer ? undefined : toolSchemas,
      onWireRequest: (req) => emitWireRequest(req, { round: roundNumber, forceAnswer }),
      onWireResponse: (res) => emitWireResponse(res, { round: roundNumber }),
      onThinkingDelta: (delta) => {
        if (!thinkingStep) {
          seq += 1;
          thinkingStarted = Date.now();
          thinkingStep = {
            id: `step-${seq}`,
            kind: "thinking",
            title: round === 0 ? "意图分析与规划" : "综合工具结果",
            subtitle: options.settings.model,
            duration_ms: 0,
            status: "running",
            summary: "正在分析上下文…",
            detail: delta,
          };
          steps.push(thinkingStep);
          options.emit({ type: "step_start", step: thinkingStep });
          lastThinkingEmit = Date.now();
          return;
        }
        thinkingStep = {
          ...thinkingStep,
          duration_ms: Date.now() - thinkingStarted,
          detail: (thinkingStep.detail + delta).slice(0, 8000),
          summary: summarizeThinking(thinkingStep.detail + delta),
        };
        steps[steps.findIndex((item) => item.id === thinkingStep!.id)] = thinkingStep;
        if (Date.now() - lastThinkingEmit >= 180) {
          lastThinkingEmit = Date.now();
          options.emit({ type: "step_update", step: thinkingStep });
        }
      },
      onContentDelta: (delta) => {
        finishThinking();
        if (!roundContent && fullContent.trim()) {
          fullContent += "\n\n";
          options.emit({ type: "text_delta", delta: "\n\n" });
        }
        roundContent += delta;
        fullContent += delta;
        options.emit({ type: "text_delta", delta });
      },
    });

    finishThinking();
    recordUsage(completion.tokensIn, completion.tokensOut);
    recorder?.emit({
      agentId,
      round: roundNumber,
      source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
      kind: "budget_tick",
      title: `预算水位 · Round ${roundNumber}/${MAX_AGENT_ROUNDS}`,
      data: {
        round: roundNumber,
        maxRounds: MAX_AGENT_ROUNDS,
        maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
        forced: forceAnswer,
        lastPromptTokens,
        totalPromptTokens: hasPromptTokens ? totalPromptTokens : undefined,
        totalCompletionTokens: hasCompletionTokens ? totalCompletionTokens : undefined,
      },
    });

    if (forceAnswer || !completion.toolCalls?.length) {
      if (!fullContent.trim() && proposals.length > 0) {
        const hasPlan = proposals.some((item) => item.intent === "task_plan");
        const fallback = hasPlan
          ? "已为你整理好任务执行计划，请核对各步骤参数后点击「确认并执行全部」。"
          : "已为你整理好操作确认卡片，请核对参数后点击「确认执行」。";
        recorder?.emit({
          agentId,
          round: roundNumber,
          source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
          kind: "guardrail_event",
          title: "空正文但存在确认卡片，自动补齐标准引导文案",
          data: {
            rule: "P-07_empty_content_proposal_fallback",
            proposalsCount: proposals.length,
            fallbackText: fallback,
          },
        });
        fullContent = fallback;
        options.emit({ type: "text_delta", delta: fallback });
      }
      if (!fullContent.trim() && proposals.length === 0) {
        const synthesisPrompt =
          "你上一轮没有输出面向用户的正文回复。请直接基于已获取的工具结果用简体中文给出完整、准确的最终答复。";
        recorder?.emit({
          agentId,
          round: roundNumber,
          source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
          kind: "guardrail_event",
          title: "推理模型仅输出思考/空正文，触发无工具兜底合成",
          data: {
            rule: "P-07_empty_content_synthesis",
            injectedSystemPrompt: synthesisPrompt,
          },
        });
        const synthesis = await streamChatCompletion(
          options.settings,
          [...messages, { role: "system", content: synthesisPrompt }],
          {
            signal: options.signal,
            temperature: 0.2,
            onWireRequest: (req) =>
              emitWireRequest(req, { round: roundNumber + 1, forceAnswer: true, synthesis: true }),
            onWireResponse: (res) =>
              emitWireResponse(res, { round: roundNumber + 1, synthesis: true }),
            onContentDelta: (delta) => {
              fullContent += delta;
              options.emit({ type: "text_delta", delta });
            },
          },
        );
        recordUsage(synthesis.tokensIn, synthesis.tokensOut);
        if (!fullContent.trim() && synthesis.content.trim()) {
          fullContent = synthesis.content.trim();
          options.emit({ type: "text_delta", delta: fullContent });
        }
        if (!fullContent.trim()) {
          throw new Error("模型未返回有效回复内容，请稍后重试");
        }
      }
      return { content: fullContent.trim(), steps, proposals, usage: buildUsage() };
    }

    messages.push(assistantToolMessage(completion.content || "", completion.toolCalls));

    for (const [callIndex, call] of completion.toolCalls.entries()) {
      if (callIndex >= MAX_TOOL_CALLS_PER_ROUND) {
        const skippedBody = JSON.stringify({
          skipped: true,
          hint: `单轮最多执行 ${MAX_TOOL_CALLS_PER_ROUND} 次工具调用，请改用 release_date / release_name / keyword / ids 等筛选参数一次性查询，不要逐条穷举。`,
        });
        recorder?.emit({
          agentId,
          round: roundNumber,
          source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "runChatAgentTurn" },
          kind: "guardrail_event",
          title: `单轮工具调用超上限（>${MAX_TOOL_CALLS_PER_ROUND}），跳过 ${call.name}`,
          data: {
            rule: "P-06_max_tool_calls_per_round_skip",
            callIndex,
            maxToolCallsPerRound: MAX_TOOL_CALLS_PER_ROUND,
            toolCallId: call.id,
            name: call.name,
            rawArguments: call.arguments,
            injectedToolResponse: skippedBody,
          },
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: skippedBody,
        });
        continue;
      }
      const tool = toolMap.get(call.name);
      const classified = classifyToolStep(call.name, tool);
      seq += 1;
      const started = Date.now();
      let step: ChatAgentStep = {
        id: `step-${seq}`,
        kind: classified.kind,
        title: tool?.label || classified.toolName,
        subtitle: classified.kind === "mcp" ? classified.serverName : tool?.category || "Tool",
        tool_name: classified.toolName,
        ...(classified.serverName ? { server_name: classified.serverName } : {}),
        duration_ms: 0,
        status: "running",
        summary: "正在执行…",
        detail: "",
      };
      steps.push(step);
      options.emit({ type: "step_start", step });

      let args: Record<string, unknown> = {};
      let toolOutput: unknown;
      let toolProposal: ChatActionProposal | undefined;
      let toolSummary = "";
      let toolError = "";
      try {
        args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
        if (!tool) throw new Error(`未知工具：${call.name}`);
        const result = await tool.execute(args);
        toolOutput = result.data;
        toolSummary = result.summary;
        toolProposal = result.proposal;
        if (result.proposal) {
          proposals.push(result.proposal);
          options.emit({ type: "action_card", proposal: result.proposal });
        }
        step = {
          ...step,
          duration_ms: Math.max(1, Date.now() - started),
          status: "completed",
          summary: result.summary,
          detail: JSON.stringify({ args, result: result.data }, null, 2).slice(0, 4000),
        };
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "工具调用失败";
        toolError = message;
        toolSummary = message;
        toolOutput = { error: message };
        step = {
          ...step,
          duration_ms: Math.max(1, Date.now() - started),
          status: "error",
          summary: message,
          detail: JSON.stringify({ args, error: message }, null, 2).slice(0, 4000),
        };
      }
      steps[steps.findIndex((item) => item.id === step.id)] = step;
      options.emit({ type: "step_done", step });

      const rawSerialized = JSON.stringify(toolOutput);
      const modelVisibleContent = serializeToolOutput(toolOutput);
      const wasTruncated = rawSerialized.length > MAX_TOOL_OUTPUT_CHARS;
      recorder?.emit({
        agentId,
        round: roundNumber,
        durationMs: step.duration_ms,
        source: resolveChatToolSource(call.name),
        kind: "tool_execution",
        title: `调用工具 ${call.name}${tool?.label ? `（${tool.label}）` : ""}`,
        data: {
          toolCallId: call.id,
          name: call.name,
          label: tool?.label || classified.toolName,
          category: tool?.category || "Tool",
          kind: classified.kind,
          ...(classified.serverName ? { serverName: classified.serverName } : {}),
          rawArguments: call.arguments,
          args,
          rawResult: toolOutput,
          rawChars: rawSerialized.length,
          modelVisibleContent,
          modelVisibleChars: modelVisibleContent.length,
          truncated: wasTruncated,
          summary: toolSummary,
          ...(toolProposal ? { proposal: toolProposal } : {}),
          ...(toolError ? { error: toolError } : {}),
        },
      });
      if (wasTruncated) {
        recorder?.emit({
          agentId,
          round: roundNumber,
          source: { file: "frontend/client/runtime/ai/chat-agent.ts", fn: "serializeToolOutput" },
          kind: "guardrail_event",
          title: `工具 ${call.name} 返回超 ${MAX_TOOL_OUTPUT_CHARS} 字符，已包装为合法 JSON 截断对象`,
          data: {
            rule: "P-01_tool_output_json_truncation",
            toolName: call.name,
            originalChars: rawSerialized.length,
            limitChars: MAX_TOOL_OUTPUT_CHARS,
            rawResult: toolOutput,
            modelVisibleContent,
          },
        });
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: modelVisibleContent,
      });
    }
  }

  return { content: fullContent.trim(), steps, proposals, usage: buildUsage() };
}
