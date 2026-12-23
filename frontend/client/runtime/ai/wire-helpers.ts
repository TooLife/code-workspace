/**
 * @module runtime/ai/wire-helpers
 * @description OpenAI 兼容协议报文拼装、工具参数解析与 X-Ray 飞行记录仪 Wire 报文打点工具集。
 *
 * 在 `runtime/ai/` 中的定位：
 * - 由主对话引擎（`chat-agent.ts`）与子循环引擎（`agent-loop.ts`）共享的协议层公共工具，
 *   避免两套 ReAct 循环重复维护 OpenAI Function Calling 报文格式与飞行记录仪 `llm_request`/`llm_response` 结构。
 * - 对应《Agent 工程风险与踩坑台账》中的 `[P-17]`（Agent X-Ray 透视台逐轮 Wire 报文零隐藏录制）。
 *
 * 关键体积优化设计：
 * - 一次多轮 ReAct 通常会调用 10~30 轮 LLM，而每轮请求体中的 `tools` Schema 列表往往高达 20~50KB 且跨轮完全不变；
 * - 因此 `emitLlmWireRequest()` 在录制 `llm_request` 事件前会计算包含完整 `tools` 在内的 `estimatedPromptTokens`，
 *   然后从落盘的 `body` 中剥离重复的 `tools` 数组并用 `toolsRef: "<agentId>:agent_start"` 指向该 Agent 启动事件中保存的唯一一份完整 Schema，
 *   既保证前端透视台能还原 100% 原始工具定义，又避免单次运行 JSONL 文件膨胀 10 倍。
 */
import { foldMessagesImagesForPersistence, lookupImageMetaByUrl } from "./attachments.ts";
import { estimateChatRequestBodyTokens, estimateTokens } from "./context-usage.ts";
import type { AgentXRaySource, FlightRecorder } from "./flight-recorder.ts";
import type { ChatMessage, ChatToolCall, LlmWireRequest, LlmWireResponse } from "./llm-client.ts";

/**
 * 转换为 OpenAI Function Calling Schema 所需的最小工具描述切片。
 * 同时兼容主对话 `ChatAgentTool` 与子循环 `AgentTool`。
 */
export type ToolSchemaInput = {
  /** 工具唯一调用名（供 LLM 在 `tool_calls[].function.name` 中引用）。 */
  name: string;
  /** 面向 LLM 的工具功能与使用约束说明。 */
  description: string;
  /** 工具入参的 JSON Schema 对象（顶层一般为 `type: "object"`）。 */
  parameters: Record<string, unknown>;
};

/**
 * 将内部工具定义列表转换为 OpenAI Chat Completions 标准的 `tools` 请求参数格式。
 *
 * @param tools - 内部工具定义数组。
 * @returns 符合 `{ type: "function", function: { name, description, parameters } }` 结构的数组。
 */
export function toToolSchemas(tools: ToolSchemaInput[]) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * 构造包含工具调用列表的 `assistant` 角色消息，用于追加到对话历史 `messages[]`。
 *
 * OpenAI 协议约束：
 * - 紧随其后的每条 `role: "tool"` 消息都必须通过 `tool_call_id` 精确对应本消息中 `tool_calls[].id`；
 * - 即使模型本轮在发出 `tool_calls` 时未输出任何正文，`content` 也保持字符串（空串 `""`），避免部分兼容网关拒绝 `null`。
 *
 * @param content - 模型本轮附带的正文内容（可能为空串或简短过场说明）。
 * @param calls - 模型本轮发起的工具调用列表。
 * @returns 可直接写入 `ChatMessage[]` 历史的 `assistant` 消息对象。
 */
export function assistantToolMessage(content: string, calls: ChatToolCall[]): ChatMessage {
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

/**
 * 严格解析 LLM Function Calling 返回的原始 `arguments` JSON 字符串。
 *
 * 容错与安全边界：
 * - 无参工具常见模型返回空串 `""` 或空白字符串，此时统一归一化为空对象 `{}`；
 * - JSON 语法非法时透传 `JSON.parse` 抛出的 `SyntaxError`，由上层循环转为结构化工具错误反馈给模型自纠；
 * - 额外校验解析结果必须是非数组、非 null 的普通对象（防止模型传 `"null"`、`"[1,2]"` 或 `"123"` 导致下游属性访问异常）。
 *
 * @param raw - 模型在 `tool_call.function.arguments` 中返回的原始字符串。
 * @returns 解析后的参数键值对对象。
 * @throws 当 JSON 语法非法或顶层值不是 JSON 对象时抛出异常。
 */
export function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("工具参数必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/**
 * 保证永远返回字符串的安全 JSON 序列化辅助函数。
 *
 * 为什么要包装 `JSON.stringify`：
 * - 在 JS 中 `JSON.stringify(undefined)` 返回 `undefined` 而非字符串；
 * - 若工具返回 `undefined` 直接参与 `.length` 截断判断或写入 `role: "tool"` 消息体，会触发运行时类型错误或非法报文，
 *   因此统一兜底为 `"null"`。
 *
 * @param value - 任意待序列化值。
 * @returns 合法 JSON 字符串。
 */
export function safeJsonStringify(value: unknown): string {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? "null" : serialized;
}

/**
 * 向 Agent X-Ray 飞行记录仪写入一条 `llm_request`（发往模型网关的原始 HTTP 请求）事件。
 *
 * 录制细节：
 * - 当 `recorder` 为 `undefined`（未开启录制）时立即空返回，保证零序列化开销；
 * - 先对包含完整 `tools` 在内的原始 `req.body` 调用 `estimateTokens()`，得到贴近真实计费口径的估算输入 Token；
 * - 再把重复的 `body.tools` 替换为 `toolsCount` 与 `toolsRef` 引用指针（`"<agentId>:agent_start"`），
 *   大幅降低多轮 ReAct 的 JSONL 落盘体积，同时透视台可按 `toolsRef` 还原完整工具定义。
 *
 * @param recorder - 可选的飞行记录仪实例。
 * @param meta - 本次调用的 Agent 归属、波次、轮次、源码坐标与展示标题。
 * @param req - `llm-client.ts` 回调透出的原始 HTTP 请求快照。
 */
export function emitLlmWireRequest(
  recorder: FlightRecorder | undefined,
  meta: {
    /** 发起请求的 Agent 标识（如 `"chat-main"`、`"code-search-worker-repoA"`）。 */
    agentId: string;
    /** 可选，父级协调器 Agent 标识（用于透视台构建父子执行树）。 */
    parentAgentId?: string;
    /** 可选，多仓并发调度时的波次编号（从 1 开始）。 */
    wave?: number;
    /** 当前 Agent 循环内的轮次编号（从 1 开始）。 */
    round: number;
    /** 发起调用的源码文件与函数位置，供透视台精准溯源。 */
    source: AgentXRaySource;
    /** 透视台时间线展示标题（如 `"第 2 轮主对话模型请求"`）。 */
    title: string;
    /** 可选，调用方附加的上下文扩展元数据（如 `forceAnswer`、`role`、`profileId`）。 */
    extraData?: Record<string, unknown>;
  },
  req: LlmWireRequest,
) {
  if (!recorder) return;
  const reqMessages = Array.isArray(req.body.messages) ? (req.body.messages as ChatMessage[]) : [];
  const estimatedPromptTokens = estimateChatRequestBodyTokens(req.body, lookupImageMetaByUrl);
  // 拷贝请求体：剥离跨轮不变的 `tools` 数组并用 `toolsRef` 引用，同时将多模态 base64 折叠为 `attachment://<id>`（对应 [P-17] / [P-23]）
  const bodyWithoutDupTools: Record<string, unknown> = {
    ...req.body,
    messages: foldMessagesImagesForPersistence(reqMessages),
    ...(Array.isArray(req.body.tools)
      ? { toolsCount: req.body.tools.length, toolsRef: `${meta.agentId}:agent_start` }
      : { toolsCount: 0 }),
  };
  delete bodyWithoutDupTools.tools;
  recorder.emit({
    agentId: meta.agentId,
    ...(meta.parentAgentId ? { parentAgentId: meta.parentAgentId } : {}),
    ...(meta.wave === undefined ? {} : { wave: meta.wave }),
    round: meta.round,
    source: meta.source,
    kind: "llm_request",
    title: meta.title,
    data: {
      url: req.url,
      method: req.method,
      headers: req.headers,
      timeoutMs: req.timeoutMs,
      ...(meta.extraData ?? {}),
      messageCount: reqMessages.length,
      // 注意：必须在剥离 tools 前基于完整 `req.body` 估算 Token（且按视觉 Tile 估算图片而非 base64 字符数）
      estimatedPromptTokens,
      body: bodyWithoutDupTools,
    },
  });
}

/**
 * 向 Agent X-Ray 飞行记录仪写入一条 `llm_response`（模型网关返回的完整响应）事件。
 *
 * 录制内容涵盖：
 * - HTTP 层指标：`ok`、`status`、`contentType`、`stream`、`durationMs`、`sseChunkCount`、`error`、`rawJson`；
 * - 语义层完整输出：`thinking`（思考链原文及字数）、`content`（正文原文及字数）、`toolCalls`、`finishReason`；
 * - Token 统计：`usage.promptTokens` / `usage.completionTokens`（网关实测）与 `estimatedCompletionTokens`（本地兜底估算，合并思考链与正文）。
 *
 * @param recorder - 可选的飞行记录仪实例。
 * @param meta - 本次响应归属的 Agent 标识、波次、轮次、源码坐标与展示标题。
 * @param res - `llm-client.ts` 回调透出的原始 HTTP 响应与聚合补全结果。
 */
export function emitLlmWireResponse(
  recorder: FlightRecorder | undefined,
  meta: {
    /** 发起请求的 Agent 标识。 */
    agentId: string;
    /** 可选，父级协调器 Agent 标识。 */
    parentAgentId?: string;
    /** 可选，波次编号。 */
    wave?: number;
    /** 当前循环轮次编号。 */
    round: number;
    /** 源码坐标，供透视台精准溯源。 */
    source: AgentXRaySource;
    /** 透视台时间线展示标题。 */
    title: string;
  },
  res: LlmWireResponse,
) {
  if (!recorder) return;
  const c = res.completion;
  recorder.emit({
    agentId: meta.agentId,
    ...(meta.parentAgentId ? { parentAgentId: meta.parentAgentId } : {}),
    ...(meta.wave === undefined ? {} : { wave: meta.wave }),
    round: meta.round,
    durationMs: res.durationMs,
    source: meta.source,
    kind: "llm_response",
    title: meta.title,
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
        // 推理模型的 thinking 同样计入输出配额，因此估算补全 Token 时需将 thinking 与 content 合并统计
        estimatedCompletionTokens: estimateTokens((c?.thinking || "") + (c?.content || "")),
      },
    },
  });
}
