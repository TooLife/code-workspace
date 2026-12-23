/**
 * @module runtime/ai/agent-loop
 * @description 隔离式 ReAct 子循环执行引擎（Isolated Sub-Agent / Skill ReAct Loop）。
 *
 * 在 `runtime/ai/` 中的定位：
 * - 专为重型只读分析与后台隔离 Skill（如 `/code-search`、`/staging-review`、`/repo-summary`、
 *   `/impact-analysis`、`/think`、`/requirement-draft`）以及并发单仓 Sub-Agent（`repo-worker.ts`）打造的独立 ReAct 内核；
 * - 与主对话 `chat-agent.ts` 的区别：不持有用户历史对话与 HITL 写操作确认卡片状态机，而是聚焦于**四维预算管控**、
 *   **安全工具截断**、**过场正文隔离**与**带完整证据的无工具流式优雅收口**，避免把数十轮源码查证塞进主对话窗口（对应 `[P-02]`）。
 *
 * 内置的核心工程护栏清单：
 * - `[P-01]` / `[P-16]`：`serializeLoopToolOutput()` 超限包装为合法 JSON 截断对象，并支持按工具覆写 `maxOutputChars`（如 `analyze_repos` 28KB）；
 * - `[P-06]`：同轮 `(name, arguments)` 去重复用；参数被拒仅累加 `failed`（达 `MAX_TOOL_FAILURES = 6` 熔断）而不消耗成功 `toolRounds` 配额；
 * - `[P-15]`：工具轮伴随文本清零防误作终稿；支持 `reserveMs` 预留收口窗口，在逼近 `deadline` 或触达 `maxTokens` 且已有工具证据时，
 *   摘掉 `tools` 以 120s 流式 `streamChatCompletion` 完成最终报告合成并标注 `graceful: true`；
 * - `[P-19]`：调用 `tool.execute()` 前统一执行 `validateToolArgsAgainstSchema()` JSON Schema 强校验；
 * - `[P-20]`：LLM 请求退避重试自动打点 `P-20_llm_backoff_retry`；
 * - `[P-21]`：可选开启跨轮 `DoomLoopDetector`（`warning` 注入纠偏，`break` 触发下一轮强制无工具收口）。
 */
import { lookupImageMetaByUrl } from "./attachments.ts";
import {
  estimateChatMessageContentTokens,
  estimateChatRequestBodyTokens,
  estimateTokens,
} from "./context-usage.ts";
import { DoomLoopDetector } from "./doom-loop.ts";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";
import {
  completeChat,
  extractChatMessageText,
  streamChatCompletion,
  type AiSettings,
  type ChatMessage,
  type ChatMessageContent,
} from "./llm-client.ts";
import type { RetryContext } from "./retry.ts";
import { formatSchemaValidationError, validateToolArgsAgainstSchema } from "./schema-validator.ts";
import { summarizeToolResult, systemHash, type TraceDraft } from "./trace.ts";
import {
  assistantToolMessage,
  emitLlmWireRequest,
  emitLlmWireResponse,
  parseToolArguments,
  safeJsonStringify,
  toToolSchemas,
} from "./wire-helpers.ts";

/**
 * 隔离 ReAct 子循环中的工具定义契约（较主对话 `ChatAgentTool` 更轻量，无 HITL 审批钩子）。
 */
export type AgentTool = {
  /** 工具唯一调用名。 */
  name: string;
  /** 面向 LLM 的工具功能与参数使用说明。 */
  description: string;
  /** 工具入参的 JSON Schema 定义（同时发往 LLM 网关和用于 `[P-19]` 运行时前置校验）。 */
  parameters: Record<string, unknown>;
  /** 可选，覆盖单条工具返回字符上限（默认 `10_000`；例如多仓聚合工具 `analyze_repos` 需覆写为 `28_000`，对应 `[P-16]`）。 */
  maxOutputChars?: number;
  /** 可选，显式声明工具所在源码位置，便于 X-Ray 透视台精确溯源。 */
  source?: AgentXRaySource;
  /** 工具实际异步执行函数（入参已通过 JSON 解析与 Schema 校验）。 */
  execute: (args: Record<string, unknown>) => Promise<unknown>;
};

/**
 * 解析工具在 X-Ray 透视台中的源码定位坐标：
 * 优先使用工具显式声明的 `tool.source`，缺省时按常见内置共享工具名表自动补全精确文件与函数坐标。
 */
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

/**
 * 子循环因触达预算上限而终止的原因枚举：
 * - `"rounds"`：达到最大成功工具调用轮次；
 * - `"tokens"`：累计消耗 Token 触达 `maxTokens`；
 * - `"timeout"`：墙钟超时或触发 `reserveMs` 预留收口窗口。
 */
export type LoopStop = "rounds" | "tokens" | "timeout";

/**
 * 子循环共享的可变预算账本（多个并发 Sub-Agent 或外层协调器可共享同一份 `LoopBudget` 实现全局总预算管控）。
 */
export type LoopBudget = {
  /** 已消耗的估算或实测 Token（原地累加）。网关返回 `usage` 时优先用实测值，否则使用统一 BPE 估算。 */
  tokens: number;
  /** 绝对墙钟截止时间戳（`Date.now() + durationMs` 毫秒级）。 */
  deadline: number;
  /** 已成功执行的工具调用累计次数（原地累加；参数校验被拒或抛错的失败调用不计入此配额）。 */
  toolRounds: number;
  /** 可选，覆盖默认总 Token 上限 `MAX_TOKENS`（`80_000`）。 */
  maxTokens?: number;
  /** 可选，覆盖默认成功工具调用上限 `MAX_TOOL_ROUNDS`（`200`）。 */
  maxToolRounds?: number;
  /**
   * 可选，预留给无工具最终报告合成的收口时间窗口（毫秒，对应 `[P-15]`）。
   * 当距 `deadline` 剩余不足该毫秒数且历史中已有工具证据时，提前停止继续查数并切入流式最终总结。
   */
  reserveMs?: number;
};

/**
 * 子循环实时向上层 Skill / SSE 步骤条透传的增量过程事件联合类型。
 */
export type AgentLoopStepEvent =
  | {
      /** 推理模型的思考链片段。 */
      kind: "thinking";
      content: string;
    }
  | {
      /** 某工具即将开始执行（参数已完成解析，尚未校验/运行）。 */
      kind: "tool_start";
      name: string;
      args: Record<string, unknown>;
    }
  | {
      /** 某工具执行结束（含成功结果、人类摘要、耗时及可选错误文案）。 */
      kind: "tool_done";
      name: string;
      args: Record<string, unknown>;
      result: unknown;
      summary: string;
      durationMs: number;
      error?: string;
    };

/** 单次隔离分析里成功取数调用的默认上限（参数被拒不计入）；多仓库 Staging 比对常需大量 `list_range_commits`。 */
export const MAX_TOOL_ROUNDS = 200;
/** 同一子循环内累计工具报错/参数被拒的熔断次数；达到后下一轮摘除全部工具强制按已有证据作答（对应 `[P-06]`）。 */
export const MAX_TOOL_FAILURES = 6;
/** 单次隔离分析的默认总 Token 预算（`80_000`）；超出后若有工具证据则触发无工具收口，否则直接停止。 */
export const MAX_TOKENS = 80_000;
/** 单次隔离分析的默认墙钟上限（`300_000ms` = 5 分钟）。 */
export const MAX_DURATION_MS = 300_000;
/** 子循环单条工具返回的默认字符上限（10KB），超限时包装为合法 JSON 避免截断破坏结构（对应 `[P-01]`）。 */
export const MAX_LOOP_TOOL_OUTPUT_CHARS = 10_000;

/**
 * 将子循环工具返回值序列化为发给模型的 JSON 字符串，并在超限时包装为**合法 JSON 截断结构**（对应 `[P-01]`、`[P-16]`）。
 *
 * 为什么要预留 `overhead = 280` 字符包装成 JSON 对象而非直接 `.slice(0, limit)`：
 * - 裸截断 JSON 字符串会产生半截非法 JSON，模型难以理解数据缺失位置，极易诱发反复重调死循环；
 * - 包装后的 `{ truncated: true, original_chars, hint, preview }` 本身仍是合法 JSON，且附带明确的收敛筛选建议，
 *   能有效引导模型缩小 `repos`、`path_prefix` 或行号范围后精确重查。
 *
 * @param result - 工具原始返回值。
 * @param limit - 允许的最大字符数（默认 `10_000`，可由 `AgentTool.maxOutputChars` 按工具覆写）。
 * @returns 可安全写入 `role: "tool"` 消息体的合法 JSON 字符串。
 */
export function serializeLoopToolOutput(
  result: unknown,
  limit = MAX_LOOP_TOOL_OUTPUT_CHARS,
): string {
  const raw = safeJsonStringify(result);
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

/**
 * 运行一次完整的隔离式 ReAct 子循环（Thought → Action/Tool → Observation → ... → Final Answer）。
 *
 * 核心执行闭环（每轮 `while (true)` 依次经过 5 个阶段）：
 * 1. **预算与收口判定**：检查取消信号、剩余墙钟、`reserveMs` 预留窗口、Token 水位、`toolRounds`、累计 `failed` 及跨轮死循环熔断；
 *    - 若尚未获取任何工具证据即触达硬超时或 Token 上限，直接返回空结果及 `stop` 避免无效调用；
 *    - 若已有工具证据且任一收口条件触发，置 `forced = true`，注入强制无工具总结指令，并以至少 `120s` 超时走流式收口；
 * 2. **模型调用（3 种传输模式）**：
 *    - `forced === true`：无 `tools` 流式 `streamChatCompletion`，确保长报告不因非流式超时断尾（`[P-15]`）；
 *    - `streamResponses === true`（非强制轮）：带 220 字符/Markdown 标题缓冲守卫的流式调用，既实时输出长终稿又防止工具轮短过场话泄漏到前端；
 *    - 默认模式：非流式 `completeChat`（`temperature: 0`）；
 * 3. **终态出口判断**：若本轮为强制收口轮或模型不再请求工具，记录轨迹并依据触发原因返回 `{ content, stop?, graceful? }`；
 * 4. **工具轮过场话清零**：一旦本轮返回了 `toolCalls`，先将 `assistantToolMessage` 压入历史，随即把 `content = ""` 清零（`[P-15]`），
 *    防止“正在发起第二波检索…”之类的过场文案在后续提前结束时被错当终稿；
 * 5. **逐工具执行与护栏流水线**：同轮去重（`[P-06]`） → 参数解析 → JSON Schema 强校验（`[P-19]`） → 执行工具 → 统计成功/失败配额 →
 *    安全 JSON 截断包装（`[P-01]`/`[P-16]`） → 双版本录制 X-Ray → 可选跨轮死循环检测（`[P-21]`）。
 *
 * @param options - 模型配置、提示词、工具集、共享预算账本、轨迹写入器及可选流式/观测钩子。
 * @returns 最终输出文本，以及可选的预算终止原因 `stop` 与优雅预留收口标记 `graceful`。
 */
export async function runAgentLoop(options: {
  /** 本子循环使用的 LLM 网关配置（可由 `model-router.ts` 按 `coordinator` / `worker` 角色路由而来）。 */
  settings: AiSettings;
  /** 子循环系统提示词。 */
  system: string;
  /** 子循环初始用户任务提示词（纯文本或多模态 `ChatMessageContentPart[]`）。 */
  user: ChatMessageContent;
  /** 本子循环可调用的受控工具清单。 */
  tools: AgentTool[];
  /** 共享可变四维预算账本。 */
  budget: LoopBudget;
  /** 旧版精简审查轨迹写入回调（`trace.ts`）。 */
  trace: (step: TraceDraft) => void;
  /** 可选，X-Ray 飞行记录仪实例。 */
  recorder?: FlightRecorder;
  /** 可选，该子 Agent 在透视台执行树中的归属元数据（支持多波次并发子仓树状呈现）。 */
  agentMeta?: { agentId: string; parentAgentId?: string; wave?: number; role?: string };
  /** 可选，面向前端步骤条的实时思考/工具进度回调。 */
  onStep?: (event: AgentLoopStepEvent) => void;
  /** 可选，流式正文增量回调（强制收口轮或开启 `streamResponses` 时实时吐出报告片段）。 */
  onContentDelta?: (delta: string) => void;
  /** 可选，是否在非强制轮也启用流式读取（内置防过场话泄漏缓冲），默认 `false`。 */
  streamResponses?: boolean;
  /** 可选，是否开启跨轮语义死循环熔断（默认 `false`，保持底层四维预算精确契约；高层 Skill 显式开启）。 */
  doomLoopGuard?: boolean;
  /** 可选，外部取消信号。 */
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
  const schemas = toToolSchemas(options.tools);
  // 将初始 System + User 提示词的估算 Token 预先计入预算账本（多模态图片按视觉 Tile 估算）
  options.budget.tokens +=
    estimateTokens(options.system) +
    estimateChatMessageContentTokens(options.user, lookupImageMetaByUrl);
  options.trace({
    type: "prompt",
    model: options.settings.model,
    system: options.system,
    user: extractChatMessageText(options.user),
    tokensIn: options.budget.tokens,
    systemHash: systemHash(options.system),
  });
  // 在 agent_start 中一次性落盘完整 tools Schema，后续各轮 llm_request 通过 toolsRef 引用以节省 10 倍磁盘体积
  recorder?.emit({
    ...agentBase,
    source: { file: "frontend/client/runtime/ai/agent-loop.ts", fn: "runAgentLoop" },
    kind: "agent_start",
    title: `启动隔离循环 Agent（${agentId}）`,
    data: {
      model: options.settings.model,
      baseUrl: options.settings.baseUrl,
      ...(options.agentMeta?.role ? { role: options.agentMeta.role } : {}),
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
  const doomDetector = new DoomLoopDetector();
  let doomLoopForceClose = false;
  let content = "";
  let failed = 0;
  let loopRound = 0;

  while (true) {
    if (options.signal?.aborted) throw new Error("任务已取消");
    loopRound += 1;
    const remaining = options.budget.deadline - Date.now();
    // 判定是否已经至少获得过 1 条真实工具观测，决定超预算时是“直接空退出”还是“保留证据强制总结收口”
    const hasToolEvidence = messages.some((item) => item.role === "tool");
    const reserveTriggered =
      reserveMs > 0 && remaining > 0 && remaining <= reserveMs && hasToolEvidence;
    const deadlineReached = remaining <= 0 || reserveTriggered;
    // 尚未拿到任何工具证据就已硬超时或 Token 耗尽时，不再多发一次无意义请求，直接返回对应 stop 原因
    if (remaining <= 0 && !hasToolEvidence) return { content: "", stop: "timeout" };
    const tokenBudgetReached = options.budget.tokens >= maxTokens;
    if (tokenBudgetReached && !hasToolEvidence) {
      return { content: "", stop: "tokens" };
    }
    const roundsReached = options.budget.toolRounds >= maxToolRounds;

    // 汇总本轮触发强制无工具收口的全部原因（供 X-Ray 护栏事件清晰归因）
    const forceReasons: string[] = [];
    if (doomLoopForceClose) forceReasons.push("doomLoopDetected");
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
    // 强制收口轮放宽至至少 120s 流式超时，避免万字长报告在最后一步被 30s 短超时腰斩（对应 [P-15]）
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

    const llmSource: AgentXRaySource = {
      file: "frontend/client/runtime/ai/llm-client.ts",
      fn: forced || options.streamResponses ? "streamChatCompletion" : "completeChat",
    };
    const onWireRequest = (req: Parameters<typeof emitLlmWireRequest>[2]) =>
      emitLlmWireRequest(
        recorder,
        {
          ...agentBase,
          round: loopRound,
          source: llmSource,
          title: forced
            ? `LLM 请求 · ${agentId} Round ${loopRound}（强制收口无工具）`
            : `LLM 请求 · ${agentId} Round ${loopRound}`,
          extraData: { forced, forceReasons },
        },
        req,
      );
    const onWireResponse = (res: Parameters<typeof emitLlmWireResponse>[2]) =>
      emitLlmWireResponse(
        recorder,
        {
          ...agentBase,
          round: loopRound,
          source: llmSource,
          title: `LLM 响应 · ${agentId} Round ${loopRound}（HTTP ${res.status}）`,
        },
        res,
      );

    const onRetry = (retryCtx: RetryContext) => {
      recorder?.emit({
        ...agentBase,
        round: loopRound,
        source: { file: "frontend/client/runtime/ai/retry.ts", fn: "executeWithBackoffRetry" },
        kind: "guardrail_event",
        title: `LLM 网关瞬态错误触发第 ${retryCtx.attempt}/${retryCtx.maxAttempts} 次指数退避重试（${retryCtx.delayMs}ms）`,
        data: {
          rule: "P-20_llm_backoff_retry",
          attempt: retryCtx.attempt,
          maxAttempts: retryCtx.maxAttempts,
          delayMs: retryCtx.delayMs,
          backoffStrategy: retryCtx.backoffStrategy,
          ...(retryCtx.status === undefined ? {} : { status: retryCtx.status }),
          reason: retryCtx.reason,
          model: options.settings.model,
        },
      });
    };

    let completion;
    if (forced) {
      // 模式 A：强制收口轮——摘除 tools 并启用流式输出，实时推送终稿增量
      completion = await streamChatCompletion(options.settings, requestMessages, {
        timeoutMs: callTimeoutMs,
        temperature: 0,
        signal: options.signal,
        onRetry,
        onContentDelta: options.onContentDelta,
        onWireRequest,
        onWireResponse,
      });
    } else if (options.streamResponses) {
      // 模式 B：带过场话隔离缓冲的流式调用
      // 工具调用轮中模型常在 tool_calls 之前先吐一句简短过场话（如「我来查一下仓库 A」）；
      // 因此先在 `pending` 缓冲，只有累计达到 220 字符或以 Markdown 标题（`# `）开头时才认定为正式终稿并开启透传。
      let pending = "";
      let streamingFinal = false;
      completion = await streamChatCompletion(options.settings, requestMessages, {
        timeoutMs: callTimeoutMs,
        temperature: 0,
        tools: schemas,
        signal: options.signal,
        onRetry,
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
      // 若本轮结束后确认未发起任何工具调用且是一段 <220 字的简短终稿，此时再把缓冲文本补推给调用方
      if (!completion.toolCalls?.length && pending.trim() && !streamingFinal) {
        options.onContentDelta?.(pending.trimStart());
      }
    } else {
      // 模式 C：标准非流式结构化推理轮
      completion = await completeChat(options.settings, requestMessages, callTimeoutMs, {
        temperature: 0,
        tools: schemas,
        signal: options.signal,
        onRetry,
        onWireRequest,
        onWireResponse,
      });
    }

    // 累加本轮输入与输出 Token：优先采用网关实测 usage，缺失时使用视觉安全估算兜底
    options.budget.tokens +=
      completion.tokensIn ??
      estimateChatRequestBodyTokens({ messages: messages.slice(-6) }, lookupImageMetaByUrl);
    options.budget.tokens += completion.tokensOut ?? estimateTokens(completion.content);
    content = completion.content;
    if (completion.thinking?.trim()) {
      options.trace({ type: "thinking", content: completion.thinking });
      options.onStep?.({ kind: "thinking", content: completion.thinking });
    }

    // 终态出口：本轮为强制无工具收口轮，或模型自行判定证据充足不再请求工具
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
          // 仅当由 `reserveMs` 预留窗口主动触发且成功合成非空终稿时标为 `graceful: true`，区分于硬超时中断
          ...(reserveTriggered && content.trim() ? { graceful: true } : {}),
        };
      }
      if (tokenBudgetReached) return { content, stop: "tokens" };
      if (!content.trim() && roundsReached) {
        return { content, stop: "rounds" };
      }
      return { content };
    }

    // 工具轮伴随的文本仅作为过场说明记录在 trace（parsed: false），并显式清零 `content` 防污染终稿（对应 [P-15]）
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
    messages.push(assistantToolMessage(content, completion.toolCalls));
    // tool_call 轮伴随的文本仅是过场话，绝不能在后续提前结束时被当作最终答复返回。
    content = "";

    // 本轮单轮去重表（key = "toolName\nrawArguments"），拦截模型同轮重复下发一模一样的查数调用（对应 [P-06]）
    const answered = new Map<string, string>();
    for (const call of completion.toolCalls) {
      if (options.signal?.aborted) throw new Error("任务已取消");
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
        args = parseToolArguments(call.arguments);
        options.onStep?.({ kind: "tool_start", name: call.name, args });
        if (!tool) throw new Error("未知工具");
        // [P-19] 执行前按工具 JSON Schema 强校验入参，拦截漂移参数并回注结构化纠偏说明
        const validation = validateToolArgsAgainstSchema(args, tool.parameters);
        if (!validation.ok) {
          errMsg = formatSchemaValidationError(call.name, validation.errors);
          result = { error: errMsg, validationErrors: validation.errors };
          recorder?.emit({
            ...agentBase,
            round: loopRound,
            source: {
              file: "frontend/client/runtime/ai/schema-validator.ts",
              fn: "validateToolArgsAgainstSchema",
            },
            kind: "guardrail_event",
            title: `工具 ${call.name} 参数未通过 JSON Schema 前置校验（已拦截）`,
            data: {
              rule: "P-19_tool_schema_validation",
              toolName: call.name,
              args,
              schema: tool.parameters,
              validationErrors: validation.errors,
            },
          });
        } else {
          result = await tool.execute(args);
        }
      } catch (error) {
        errMsg = error instanceof Error ? error.message : "工具调用失败";
        result = { error: errMsg };
      }

      // 配额分账：失败/参数被拒的调用只增加 `failed` 熔断计数，不消耗成功取数 `toolRounds` 配额（对应 [P-06]）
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

      // 单条工具结果超限时包装为合法 JSON 截断结构，避免残缺 JSON 诱发模型死循环（对应 [P-01] / [P-16]）
      const limit = tool?.maxOutputChars ?? MAX_LOOP_TOOL_OUTPUT_CHARS;
      const rawSerialized = safeJsonStringify(result);
      const body = serializeLoopToolOutput(result, tool?.maxOutputChars);
      const wasTruncated = rawSerialized.length > limit;
      // 向 X-Ray 同时录制未截断 `rawResult` 与模型实际可见的 `modelVisibleContent`，便于对比排查信息丢失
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

      // [P-21] 可选跨轮死循环检测：warning 注入纠偏系统消息，break 置位标记使下一轮立刻进入无工具收口
      const doom = options.doomLoopGuard
        ? doomDetector.record({
            round: loopRound,
            toolName: call.name,
            args,
            output: result,
            ...(rejected ? { error: errMsg || "error" } : {}),
          })
        : null;
      if (doom) {
        if (doom.severity === "break") doomLoopForceClose = true;
        recorder?.emit({
          ...agentBase,
          round: loopRound,
          source: {
            file: "frontend/client/runtime/ai/doom-loop.ts",
            fn: "DoomLoopDetector.record",
          },
          kind: "guardrail_event",
          title: `跨轮死循环检测（${doom.pattern} · ${doom.severity}）· ${call.name}`,
          data: {
            rule: "P-21_doom_loop_detected",
            toolName: call.name,
            pattern: doom.pattern,
            severity: doom.severity,
            repeatCount: doom.repeatCount,
            recentCalls: doom.recentCalls,
            injectedSystemPrompt: doom.message,
          },
        });
        if (doom.severity === "warning") {
          messages.push({ role: "system", content: doom.message });
        }
      }
    }
  }
}
