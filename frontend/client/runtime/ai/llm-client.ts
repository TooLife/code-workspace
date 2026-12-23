/**
 * @module runtime/ai/llm-client
 * @description OpenAI 兼容协议 LLM 网关底层客户端（支持模型列表发现、非流式补全、SSE 流式补全与自动 JSON 降级）。
 *
 * 在 `runtime/ai/` 架构中的定位：
 * - 整个客户端 AI Agent 内核唯一直接发起大模型 HTTP 请求的出口模块；
 * - 被主对话引擎（`chat-agent.ts`）、子循环引擎（`agent-loop.ts`）、历史压缩器（`compaction.ts`）与反思 Critic（`reflection.ts`）共同复用。
 *
 * 工程可靠性与踩坑护栏：
 * - `[P-07]` 推理模型兼容：流式与非流式路径同时识别 `reasoning_content`（DeepSeek/Qwen/GLM 等）与 `reasoning`（部分中转网关）字段；
 * - `[P-12]` 安全防泄露：`fetch` 强制设置 `redirect: "error"`，防止恶意或误配置网关通过 3xx 重定向把 `Authorization: Bearer <apiKey>` 转发给第三方域名；
 * - `[P-17]` 全链路 Wire 观测：所有成功/失败请求与流式/非流式响应均通过 `onWireRequest` / `onWireResponse` 钩子无损透传给飞行记录仪；
 * - `[P-20]` 受控指数退避重试：通过 `executeWithBackoffRetry()` 自动吸收 `408/429/5xx` 与底层网络抖动，并严格受限于调用方 `timeoutMs` 总截止时间与 `AbortSignal`。
 */
import {
  executeWithBackoffRetry,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  RetryableHttpError,
  type RetryContext,
} from "./retry.ts";

/**
 * 调用 OpenAI 兼容 LLM 网关所需的三要素配置（仅保存在用户本机 `state.json`，绝不上传后端）。
 */
export type AiSettings = {
  /** 网关根地址（兼容带或不带 `/v1` 后缀，例如 `https://api.openai.com/v1` 或 `https://api.deepseek.com`）。 */
  baseUrl: string;
  /** 目标模型 ID（例如 `gpt-4o`、`deepseek-reasoner`、`qwen3-coder-plus`）。 */
  model: string;
  /** 网关鉴权 Bearer API Key。 */
  apiKey: string;
};

/**
 * 从网关 `/v1/models` 接口发现的单条可用模型描述。
 */
export type AvailableAiModel = {
  /** 模型唯一标识（可直接填入 `AiSettings.model` 或路由配置）。 */
  id: string;
  /** 可选，模型归属供应商/组织名称（来自 `owned_by` 或 `ownedBy` 字段）。 */
  ownedBy?: string;
};

/**
 * OpenAI Vision 图片清晰度档位（`"low"` 固定 85 Tokens；`"auto"` / `"high"` 按分辨率分片计费）。
 */
export type ChatImageDetail = "auto" | "low" | "high";

/**
 * OpenAI Chat Completions 多模态消息内容片段（文本或图片 URL / Data URL）。
 */
export type ChatMessageContentPart =
  | {
      /** 文本片段标识。 */
      type: "text";
      /** 文本正文内容。 */
      text: string;
    }
  | {
      /** 图片片段标识。 */
      type: "image_url";
      /** 图片地址与清晰度配置（`url` 通常为 `data:image/...;base64,...`，落盘折叠态可为 `attachment://<id>`）。 */
      image_url: {
        url: string;
        detail?: ChatImageDetail;
      };
    };

/**
 * 对话消息的 `content` 类型：纯文本消息保持 `string`（保证精简网关 100% 兼容），含图消息使用多模态数组。
 */
export type ChatMessageContent = string | ChatMessageContentPart[];

/**
 * OpenAI Chat Completions 标准对话消息结构（含多模态图片与 Function Calling 工具调用字段）。
 */
export type ChatMessage = {
  /** 消息角色：`system`（系统指令）、`user`（用户输入）、`assistant`（模型回复或工具呼叫）、`tool`（工具执行结果回注）。 */
  role: "system" | "user" | "assistant" | "tool";
  /** 消息内容（纯文本为字符串，多模态用户消息为 `ChatMessageContentPart[]`）。 */
  content: ChatMessageContent;
  /** 仅 `role: "tool"` 使用，必须严格匹配前一条 `assistant.tool_calls[].id`。 */
  tool_call_id?: string;
  /** 仅 `role: "assistant"` 发起工具调用时携带，与后续 `role: "tool"` 消息一一对应。 */
  tool_calls?: Array<{
    /** 模型分配的工具调用唯一 ID。 */
    id: string;
    /** 固定为 `"function"`。 */
    type: "function";
    /** 被调用函数的名称与原始 JSON 参数字符串。 */
    function: { name: string; arguments: string };
  }>;
};

/**
 * 从字符串或多模态数组消息中提取纯文本内容（用于日志、标题与纯文本摘要场景）。
 */
export function extractChatMessageText(content: ChatMessageContent): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

/**
 * 模型网关明确拒绝多模态图片输入时抛出的专用错误，便于上层产出清晰的中文排障与设置引导（对应 `[P-23]`）。
 */
export class VisionNotSupportedError extends Error {
  readonly status: number;
  readonly model: string;
  readonly rawDetail: string;

  constructor(model: string, status: number, rawDetail: string) {
    super(
      `当前模型「${model}」不支持图片输入。请在「设置 → AI 模型」切换为支持视觉的模型（如 GPT-4o / Claude / Gemini / Qwen-VL），或在「设置 → 多模型分级路由」中单独配置「图片理解（vision）」模型后重试。`,
    );
    this.name = "VisionNotSupportedError";
    this.status = status;
    this.model = model;
    this.rawDetail = rawDetail;
  }
}

const VISION_UNSUPPORTED_RE =
  /image_url|unknown variant\s*[`'"]?image_url|expected\s*[`'"]?text[`'"]?|does not support image|does not support vision|not a multimodal|multimodal.*not supported|vision.*not supported|invalid content type.*image|image input.*not supported|cannot read image|unsupported.*image/i;

/**
 * 判断一次非 2xx 模型网关报错是否源于「当前模型不支持图片 / 多模态输入」。
 */
export function isVisionUnsupportedError(
  status: number,
  detail: string,
  hasImageParts: boolean,
): boolean {
  if (!hasImageParts) return false;
  if (status !== 400 && status !== 422 && status !== 404) return false;
  return VISION_UNSUPPORTED_RE.test(detail || "");
}

function messagesContainImages(messages: ChatMessage[]): boolean {
  return messages.some(
    (msg) => Array.isArray(msg.content) && msg.content.some((part) => part.type === "image_url"),
  );
}

/**
 * 内部归一化后的单次模型工具调用结构（由非流式响应或 SSE 增量分片重组得到）。
 */
export type ChatToolCall = {
  /** 调用 ID（若部分兼容网关省略，则按序兜底生成 `call_1`、`call_2`…）。 */
  id: string;
  /** 目标工具名称。 */
  name: string;
  /** 模型生成的参数 JSON 原始字符串（尚未 `JSON.parse`，可能为空串）。 */
  arguments: string;
};

/**
 * 单轮 LLM 补全请求的统一解析结果（屏蔽流式 SSE 与非流式 JSON 的协议差异）。
 */
export type ChatCompletion = {
  /** 模型输出的最终可见正文（若本轮仅发起工具调用或推理模型只吐思考链，可能为空串）。 */
  content: string;
  /** 可选，推理模型的思考链原文（兼容 `reasoning_content` 与 `reasoning`，仅当去除空白后非空时挂载）。 */
  thinking?: string;
  /** 可选，模型本轮要求执行的工具调用列表（仅当存在有效工具名时挂载）。 */
  toolCalls?: ChatToolCall[];
  /** 可选，网关返回的结束原因（如 `"stop"`、`"tool_calls"`、`"length"`）。 */
  finishReason?: string;
  /** 可选，网关实测的输入 Prompt Token 数（`usage.prompt_tokens`）。 */
  tokensIn?: number;
  /** 可选，网关实测的输出 Completion Token 数（`usage.completion_tokens`）。 */
  tokensOut?: number;
};

/**
 * 发往 LLM 网关的原始 HTTP 请求快照（供 X-Ray 透视台 Wire Inspector 完整还原请求报文）。
 */
export type LlmWireRequest = {
  /** 最终拼接完成的完整请求 URL（`.../v1/chat/completions`）。 */
  url: string;
  /** HTTP 方法，固定为 `"POST"`。 */
  method: "POST";
  /** 实际发送的 HTTP 请求头。 */
  headers: Record<string, string>;
  /** 序列化发送前的原始请求体对象（含 `model`、`messages`、`stream`、`tools` 等）。 */
  body: Record<string, unknown>;
  /** 本次尝试实际生效的剩余超时毫秒数。 */
  timeoutMs: number;
};

/**
 * LLM 网关 HTTP 响应与解析状态快照（供 X-Ray 透视台 Wire Inspector 排查状态码、耗时与报文）。
 */
export type LlmWireResponse = {
  /** 本次请求及读取是否整体成功。 */
  ok: boolean;
  /** HTTP 状态码（网络连接层失败尚未拿到响应头时为 `0`）。 */
  status: number;
  /** 响应头 `content-type` 原值（用于判断是否命中 `text/event-stream` 或降级为 JSON）。 */
  contentType: string;
  /** 本次实际按流式 SSE 读取（`true`）还是按整包 JSON 读取（`false`）。 */
  stream: boolean;
  /** 本次尝试从发出请求到读完响应体的墙钟耗时（毫秒，至少为 `1`）。 */
  durationMs: number;
  /** 仅流式路径存在：本次共解析了多少个有效 SSE JSON 数据分片。 */
  sseChunkCount?: number;
  /** 解析成功时附带的归一化 `ChatCompletion` 结果。 */
  completion?: ChatCompletion;
  /** 仅非流式/JSON 降级路径存在：网关返回的原始 JSON 响应体。 */
  rawJson?: unknown;
  /** 失败时附带的可读错误信息。 */
  error?: string;
};

/**
 * `streamChatCompletion()` 的流式调用配置与事件回调集合。
 */
export type StreamChatOptions = {
  /** 整次调用（含全部退避重试与流式读取）的总超时毫秒数，默认 `120_000`（2 分钟）。 */
  timeoutMs?: number;
  /** 可选，外部取消信号（如前端关闭 SSE 触发中止），与内部超时信号通过 `AbortSignal.any` 合并。 */
  signal?: AbortSignal;
  /** 可选，采样温度（如审查与 Critic 反思常传 `0` 或 `0.1` 提升确定性）。 */
  temperature?: number;
  /** 可选，模型单次回复的最大输出 Token 数（映射到协议字段 `max_tokens`）。 */
  maxTokens?: number;
  /** 可选，OpenAI 格式的 Function Calling `tools` 数组（为空时不写入请求体，避免部分网关拒收空数组）。 */
  tools?: unknown[];
  /** 可选，瞬态失败最大重试次数（默认 `2`，透传至 `retry.ts`）。 */
  maxRetries?: number;
  /** 可选，首次重试基础退避毫秒数（默认 `500`）。 */
  retryBaseDelayMs?: number;
  /** 可选，触发退避重试前的观测回调。 */
  onRetry?: (ctx: RetryContext) => void;
  /** 可选，增量思考链片段回调（每收到一段 `reasoning_content` / `reasoning` 立即触发）。 */
  onThinkingDelta?: (delta: string) => void;
  /** 可选，增量正文片段回调（每收到一段 `delta.content` 立即触发，用于打字机实时流式推送）。 */
  onContentDelta?: (delta: string) => void;
  /** 可选，HTTP 请求发出前的原始 Wire 报文观测回调。 */
  onWireRequest?: (req: LlmWireRequest) => void;
  /** 可选，HTTP 响应结束或异常时的原始 Wire 报文观测回调。 */
  onWireResponse?: (res: LlmWireResponse) => void;
};

/**
 * 规范化拼装 OpenAI 兼容端点 URL：
 * - 去除 `baseUrl` 尾部多余斜杠；
 * - 若未以 `/v1` 结尾则自动补齐 `/v1`，兼容用户填写根域名（`https://api.deepseek.com`）或完整版本前缀（`https://api.openai.com/v1`）。
 */
const endpoint = (baseUrl: string, route: string) => {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return base + (base.endsWith("/v1") ? "" : "/v1") + route;
};

/**
 * 从 OpenAI 兼容网关拉取当前可用模型列表（`GET /v1/models`），供设置页下拉选择与路由配置。
 *
 * 多供应商响应形态兼容：
 * - 标准 OpenAI 格式：`{ data: [{ id, owned_by }] }`；
 * - 部分开源/本地网关格式（如 Ollama 代理 / 自建聚合）：`{ models: [{ name/id, ownedBy }] }`；
 * - 极简格式：顶层直接返回字符串数组或对象数组。
 *
 * 最终按模型 ID 去重并按字典序升序返回。
 *
 * @param settings - 包含 `baseUrl` 与 `apiKey` 的网关连接配置。
 * @param timeoutMs - 请求超时毫秒数，默认 `15_000`。
 * @returns 去重并排序后的可用模型数组。
 * @throws 缺少地址/密钥或网关返回非 2xx 状态码时抛出中文错误。
 */
export async function listAvailableModels(
  settings: Pick<AiSettings, "baseUrl" | "apiKey">,
  timeoutMs = 15_000,
): Promise<AvailableAiModel[]> {
  if (!settings.baseUrl?.trim() || !settings.apiKey?.trim()) {
    throw new Error("缺少 AI 模型地址或密钥");
  }
  const url = endpoint(settings.baseUrl, "/models");
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${settings.apiKey.trim()}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await readErrorSnippet(response);
    throw new Error(`拉取模型列表失败（HTTP ${response.status}${detail ? `：${detail}` : ""}）`);
  }
  const payload = (await response.json()) as {
    data?: unknown;
    models?: unknown;
  };
  // 依次兼容纯数组、标准 OpenAI `{ data }` 与扩展 `{ models }` 三种包裹形态
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];
  const byId = new Map<string, AvailableAiModel>();
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id && !byId.has(id)) byId.set(id, { id });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const obj = item as { id?: unknown; name?: unknown; owned_by?: unknown; ownedBy?: unknown };
    const id = String(obj.id || obj.name || "").trim();
    if (!id || byId.has(id)) continue;
    const ownedBy = String(obj.owned_by || obj.ownedBy || "").trim();
    byId.set(id, ownedBy ? { id, ownedBy } : { id });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** 流式 SSE 重组单条工具调用时使用的内部累加器。 */
type ToolCallAccumulator = { id: string; name: string; arguments: string };

/** 非流式 Chat Completions JSON 响应体的兼容类型声明（涵盖各家推理字段扩展）。 */
type JsonCompletionBody = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      /** DeepSeek / Qwen / GLM 等主流推理模型使用的思考链字段。 */
      reasoning_content?: string | null;
      /** OpenRouter 等聚合网关常用的替代思考链字段。 */
      reasoning?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: unknown };
      }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

/** 流式 SSE 单条 `data: {...}` 分片 JSON 的兼容类型声明。 */
type SseChunk = {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: unknown };
      }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

/**
 * 将网关返回的工具调用参数归一化为字符串。
 * OpenAI 规范要求 `function.arguments` 是 JSON 字符串，但少数中转/本地模型网关会直接返回已解析对象；
 * 统一转为字符串可保证下游 `parseToolArguments()` 与历史回放行为完全一致。
 */
function normalizeToolArguments(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "";
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

/**
 * 从非 2xx HTTP 响应体中安全提取简洁的错误摘要（折叠空白并截断至 240 字符）。
 * 优先解析标准 OpenAI 错误包装 `{ error: { message } }` 或 `{ message }`，非 JSON 响应（如 Nginx 502 HTML 页）则直接截取纯文本。
 */
async function readErrorSnippet(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
      };
      const msg =
        (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ||
        parsed.message ||
        text;
      return String(msg).replace(/\s+/g, " ").trim().slice(0, 240);
    } catch {
      return text.replace(/\s+/g, " ").slice(0, 240);
    }
  } catch {
    return "";
  }
}

/**
 * 解析整包 JSON 形式的 Chat Completions 响应（同时服务于 `completeChat()` 与 `streamChatCompletion()` 的非 SSE 降级路径）。
 *
 * 注意：当作为流式降级路径调用并传入 `options` 时，会主动补发一次 `onThinkingDelta` 与 `onContentDelta`，
 * 确保上层 UI 仍能收到思考与正文更新，感知不到底层网关不支持流式传输。
 */
function parseJsonCompletion(
  result: JsonCompletionBody,
  options?: StreamChatOptions,
): ChatCompletion {
  const choice = result.choices?.[0];
  const message = choice?.message;
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
  const toolCalls: ChatToolCall[] = (message?.tool_calls || [])
    .filter((call) => Boolean(call.function?.name))
    .map((call, index) => ({
      id: call.id ? String(call.id) : `call_${index + 1}`,
      name: String(call.function?.name),
      arguments: normalizeToolArguments(call.function?.arguments),
    }));
  const content = typeof message?.content === "string" ? message.content : "";
  // 兼容不同推理模型供应商的思考字段命名（对应 [P-07]）
  const thinking =
    typeof message?.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message?.reasoning === "string"
        ? message.reasoning
        : "";
  if (thinking.trim()) options?.onThinkingDelta?.(thinking);
  if (content) options?.onContentDelta?.(content);
  return {
    content,
    ...(thinking.trim() ? { thinking } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(typeof result.usage?.prompt_tokens === "number"
      ? { tokensIn: result.usage.prompt_tokens }
      : {}),
    ...(typeof result.usage?.completion_tokens === "number"
      ? { tokensOut: result.usage.completion_tokens }
      : {}),
  };
}

/**
 * 内部统一的 `/v1/chat/completions` POST 请求发送器（内置总截止时间控制、重试护栏与 Wire 打点）。
 *
 * 关键安全与工程机制：
 * 1. `deadlineMs = Date.now() + safeTimeout`：重试循环共享同一截止时间，每次重试动态计算剩余 `remaining` 超时，
 *    避免 3 次尝试叠加导致总等待时长放大为 `3 * timeoutMs`；
 * 2. `AbortSignal.any([params.signal, timeoutSignal])`：同时响应前端断连取消与单次请求超时；
 * 3. `redirect: "error"`：严禁自动跟随 HTTP 3xx 重定向，防止网关配置错误把携带明文 `Bearer apiKey` 的请求转发至外部域名；
 * 4. `408/429/5xx` 封装为 `RetryableHttpError` 交由 `executeWithBackoffRetry()` 退避重试，其余 `4xx` 立即失败抛出。
 */
async function sendChatRequest(params: {
  settings: AiSettings;
  messages: ChatMessage[];
  stream: boolean;
  timeoutMs: number;
  temperature?: number;
  maxTokens?: number;
  tools?: unknown[];
  signal?: AbortSignal;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  onRetry?: (ctx: RetryContext) => void;
  onWireRequest?: (req: LlmWireRequest) => void;
  onWireResponse?: (res: LlmWireResponse) => void;
}): Promise<{ response: Response; contentType: string; started: number }> {
  const { settings, stream, timeoutMs } = params;
  if (!settings.baseUrl || !settings.model) throw new Error("请先配置 AI 模型");
  if (!settings.apiKey) throw new Error("请先配置 AI 模型密钥");
  const safeTimeout = Math.max(1_000, Math.floor(timeoutMs));
  const deadlineMs = Date.now() + safeTimeout;
  const url = endpoint(settings.baseUrl, "/chat/completions");
  const headers: Record<string, string> = {
    Authorization: "Bearer " + settings.apiKey,
    "Content-Type": "application/json",
  };
  const body: Record<string, unknown> = {
    model: settings.model,
    messages: params.messages,
    stream,
    ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
    ...(params.maxTokens === undefined ? {} : { max_tokens: params.maxTokens }),
    // 仅在 tools 非空时携带该字段：部分兼容网关在无工具收口轮若收到 `tools: []` 会返回 400 错误
    ...(params.tools?.length ? { tools: params.tools } : {}),
  };

  const { value } = await executeWithBackoffRetry(
    async () => {
      const remaining = Math.max(1_000, deadlineMs - Date.now());
      const timeoutSignal = AbortSignal.timeout(remaining);
      const signal = params.signal
        ? AbortSignal.any([params.signal, timeoutSignal])
        : timeoutSignal;
      const started = Date.now();
      params.onWireRequest?.({ url, method: "POST", headers, body, timeoutMs: remaining });

      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          // 禁用重定向以防 Authorization 请求头在跨站跳转中被泄露
          redirect: "error",
          signal,
        });
      } catch (failure) {
        const errMsg = failure instanceof Error ? failure.message : "网络请求失败";
        params.onWireResponse?.({
          ok: false,
          status: 0,
          contentType: "",
          stream,
          durationMs: Math.max(1, Date.now() - started),
          error: errMsg,
        });
        throw failure;
      }

      const contentType = response.headers.get("content-type") || "";
      if (!response.ok) {
        const snippet = await readErrorSnippet(response);
        const visionUnsupported = isVisionUnsupportedError(
          response.status,
          snippet,
          messagesContainImages(params.messages),
        );
        const baseMsg = `模型网关请求失败（HTTP ${response.status}），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议`;
        const errMsg = visionUnsupported
          ? new VisionNotSupportedError(settings.model, response.status, snippet).message
          : snippet
            ? `${baseMsg}：${snippet}`
            : baseMsg;
        params.onWireResponse?.({
          ok: false,
          status: response.status,
          contentType,
          stream,
          durationMs: Math.max(1, Date.now() - started),
          error: errMsg,
        });
        if (visionUnsupported) {
          throw new VisionNotSupportedError(settings.model, response.status, snippet);
        }
        // 仅对 408 / 429 / 5xx 抛出 RetryableHttpError 进入指数退避重试，其余 4xx 立即终止
        if (isRetryableHttpStatus(response.status)) {
          throw new RetryableHttpError(
            errMsg,
            response.status,
            parseRetryAfterMs(response.headers.get("retry-after")),
          );
        }
        throw new Error(errMsg);
      }

      return { response, contentType, started };
    },
    {
      maxRetries: params.maxRetries ?? 2,
      baseDelayMs: params.retryBaseDelayMs ?? 500,
      deadlineMs,
      signal: params.signal,
      onRetry: params.onRetry,
    },
  );

  return value;
}

/**
 * 读取并解析整包 JSON 响应体，并在成功或 JSON 语法异常时均完整触发 `onWireResponse` 打点。
 */
async function readJsonCompletionResponse(params: {
  response: Response;
  contentType: string;
  started: number;
  options?: StreamChatOptions;
  onWireResponse?: (res: LlmWireResponse) => void;
}): Promise<ChatCompletion> {
  let result: JsonCompletionBody;
  try {
    result = (await params.response.json()) as JsonCompletionBody;
  } catch (failure) {
    const errMsg =
      failure instanceof Error
        ? `解析模型响应 JSON 失败：${failure.message}`
        : "解析模型响应 JSON 失败";
    params.onWireResponse?.({
      ok: false,
      status: params.response.status,
      contentType: params.contentType,
      stream: false,
      durationMs: Math.max(1, Date.now() - params.started),
      error: errMsg,
    });
    throw new Error(errMsg);
  }
  const parsed = parseJsonCompletion(result, params.options);
  params.onWireResponse?.({
    ok: true,
    status: params.response.status,
    contentType: params.contentType,
    stream: false,
    durationMs: Math.max(1, Date.now() - params.started),
    completion: parsed,
    rawJson: result,
  });
  return parsed;
}

/**
 * 向用户配置的 OpenAI 兼容网关发起非流式（`stream: false`）Chat Completions 调用。
 *
 * 适用场景：
 * - 结构化批处理、历史压缩摘要（`compaction.ts`）、Critic 反思修订（`reflection.ts`）与不需要打字机输出的后台子循环。
 *
 * 空响应校验：
 * - 若返回既无 `toolCalls` 又无非空 `content`，主动抛错（防止误配置或非兼容代理返回 `{}` 200 OK 被静默吞掉）。
 *
 * @param settings - 网关地址、模型 ID 与 API Key。
 * @param messages - 完整对话消息数组。
 * @param timeout - 超时毫秒数，默认 `90_000`。
 * @param extra - 可选的采样参数、工具定义、取消信号、重试配置与 Wire 观测回调。
 * @returns 解析完成的 `ChatCompletion`。
 */
export async function completeChat(
  settings: AiSettings,
  messages: ChatMessage[],
  timeout = 90_000,
  extra?: {
    temperature?: number;
    max_tokens?: number;
    tools?: unknown[];
    signal?: AbortSignal;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    onRetry?: (ctx: RetryContext) => void;
    onWireRequest?: (req: LlmWireRequest) => void;
    onWireResponse?: (res: LlmWireResponse) => void;
  },
): Promise<ChatCompletion> {
  const { response, contentType, started } = await sendChatRequest({
    settings,
    messages,
    stream: false,
    timeoutMs: timeout,
    temperature: extra?.temperature,
    maxTokens: extra?.max_tokens,
    tools: extra?.tools,
    signal: extra?.signal,
    maxRetries: extra?.maxRetries,
    retryBaseDelayMs: extra?.retryBaseDelayMs,
    onRetry: extra?.onRetry,
    onWireRequest: extra?.onWireRequest,
    onWireResponse: extra?.onWireResponse,
  });
  const parsed = await readJsonCompletionResponse({
    response,
    contentType,
    started,
    onWireResponse: extra?.onWireResponse,
  });
  if (!parsed.toolCalls?.length && !parsed.content.trim()) {
    throw new Error("模型未返回有效文本，请确认网关兼容 Chat Completions 协议");
  }
  return parsed;
}

/**
 * 向 OpenAI 兼容网关发起流式（`stream: true`）Chat Completions 调用，并在网关不支持 SSE 时自动无缝降级为 JSON 读取。
 *
 * 核心协议兼容细节：
 * 1. **非 SSE 自动降级**：若网关忽略 `stream: true` 直接返回 `application/json`（或无 readable body），
 *    自动转交 `readJsonCompletionResponse()` 解析并补发增量回调；
 * 2. **多字节 UTF-8 跨包安全**：通过 `TextDecoder.decode(value, { stream: true })` 跨 TCP 分片解码，
 *    并在流结束时额外调用 `decoder.decode()` 与尾部残余 `buffer` 处理，防止中文字符在分片边界被拆成乱码（U+FFFD）或丢失无换行尾行；
 * 3. **流式 `delta.tool_calls` 5 级索引归并启发式**：
 *    不同厂商兼容网关在流式吐出工具调用分片时格式差异很大，因此依次采用 5 级定位策略归并到同一个 `ToolCallAccumulator`：
 *    - 优先使用标准 `tc.index`；
 *    - 缺 `index` 但带已知 `tc.id`：查 `idToIndex` 复用槽位；
 *    - 缺 `index` 且带全新 `tc.id`：分配新的自增槽位 `nextImplicitIndex++`；
 *    - 缺 `index` 与 `id` 但单包返回多个工具调用：按当前数组下标 `pos` 对齐；
 *    - 缺 `index` 与 `id` 且单包仅 1 项（典型参数续片）：追加到最近活跃槽位 `nextImplicitIndex - 1`；
 * 4. **资源防泄漏**：`finally` 块始终调用 `reader.releaseLock()` 释放底层 ReadableStream 锁。
 *
 * 注意：与 `completeChat()` 不同，本函数在无 `toolCalls` 且 `content` 为空时不直接抛错，
 * 以便上层 `chat-agent.ts` 识别「推理模型仅输出 `reasoning_content`」并执行 `[P-07]` 兜底合成或卡片回填。
 *
 * @param settings - 网关地址、模型 ID 与 API Key。
 * @param messages - 完整对话消息数组。
 * @param options - 流式增量回调、超时、工具定义、取消信号、重试配置与 Wire 观测回调。
 * @returns 完整聚合后的 `ChatCompletion`。
 */
export async function streamChatCompletion(
  settings: AiSettings,
  messages: ChatMessage[],
  options: StreamChatOptions = {},
): Promise<ChatCompletion> {
  const {
    response,
    contentType: rawContentType,
    started,
  } = await sendChatRequest({
    settings,
    messages,
    stream: true,
    timeoutMs: options.timeoutMs ?? 120_000,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    tools: options.tools,
    signal: options.signal,
    maxRetries: options.maxRetries,
    retryBaseDelayMs: options.retryBaseDelayMs,
    onRetry: options.onRetry,
    onWireRequest: options.onWireRequest,
    onWireResponse: options.onWireResponse,
  });

  // 自动降级：网关未返回 `text/event-stream`（如部分企业代理强制缓冲为 JSON 整包）时平滑切回 JSON 解析
  const contentType = rawContentType.toLowerCase();
  if (!contentType.includes("text/event-stream") || !response.body) {
    return await readJsonCompletionResponse({
      response,
      contentType: rawContentType,
      started,
      options,
      onWireResponse: options.onWireResponse,
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let content = "";
  let thinking = "";
  let finishReason = "";
  let sseChunkCount = 0;
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  // 按槽位下标暂存跨多个 SSE 分片拼接中的工具调用对象
  const toolAcc = new Map<number, ToolCallAccumulator>();
  // 记录已见过的 tool_call.id 到槽位下标的映射，兼容省略 `index` 字段的网关
  const idToIndex = new Map<string, number>();
  let nextImplicitIndex = 0;

  /**
   * 处理单行 SSE 文本：过滤非 `data:` 注释/心跳行与 `[DONE]` 结束哨兵，
   * 实时分发思考/正文增量回调，并按 5 级启发式将工具调用碎片拼接还原。
   */
  function processLine(rawLine: string) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: SseChunk;
    try {
      chunk = JSON.parse(payload) as SseChunk;
    } catch {
      // 跳过网关偶发的心跳/非 JSON 扩展行，避免单行噪声中断整段流式响应
      return;
    }
    sseChunkCount += 1;
    // 部分网关在最后一个仅含 `usage` 的独立分片中才下发 token 统计，因此需在检查 `delta` 之前优先提取
    if (typeof chunk.usage?.prompt_tokens === "number") tokensIn = chunk.usage.prompt_tokens;
    if (typeof chunk.usage?.completion_tokens === "number") {
      tokensOut = chunk.usage.completion_tokens;
    }
    const choice = chunk.choices?.[0];
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta;
    if (!delta) return;
    // 同时兼容 reasoning_content 与 reasoning 两种流式思考链字段（对应 [P-07]）
    const reasoning =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
    if (reasoning) {
      thinking += reasoning;
      options.onThinkingDelta?.(reasoning);
    }
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      options.onContentDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const [pos, tc] of delta.tool_calls.entries()) {
        // 5 级槽位解析启发式：兼容 OpenAI 标准 index、仅按 id 关联、以及无 index/id 续片等多种兼容网关实现
        let idx: number;
        if (typeof tc.index === "number") {
          idx = tc.index;
        } else if (tc.id && idToIndex.has(tc.id)) {
          idx = idToIndex.get(tc.id)!;
        } else if (tc.id) {
          idx = nextImplicitIndex;
          nextImplicitIndex += 1;
        } else if (delta.tool_calls.length > 1) {
          idx = pos;
        } else {
          idx = nextImplicitIndex > 0 ? nextImplicitIndex - 1 : 0;
        }
        if (idx >= nextImplicitIndex) nextImplicitIndex = idx + 1;
        if (tc.id) idToIndex.set(tc.id, idx);
        const current = toolAcc.get(idx) ?? { id: "", name: "", arguments: "" };
        if (tc.id) current.id = tc.id;
        // 函数名与参数均可能被网关按字节拆成多片下发，需做累加拼接
        if (tc.function?.name) current.name += tc.function.name;
        const argChunk = normalizeToolArguments(tc.function?.arguments);
        if (argChunk) current.arguments += argChunk;
        toolAcc.set(idx, current);
      }
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // 使用 `{ stream: true }` 保留跨分片截断的多字节 UTF-8 序列，防止中文字符出现替换乱码
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        processLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    // 冲刷解码器内部残留字节，并消费最后一行可能未带尾部 `\n` 的数据
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);
  } catch (failure) {
    const errMsg = failure instanceof Error ? failure.message : "读取模型流式响应失败";
    options.onWireResponse?.({
      ok: false,
      status: response.status,
      contentType: rawContentType,
      stream: true,
      durationMs: Math.max(1, Date.now() - started),
      sseChunkCount,
      error: errMsg,
    });
    throw failure;
  } finally {
    reader.releaseLock();
  }

  // 按槽位下标升序还原工具调用顺序，为省略 id 的兼容网关补齐 `call_N`，并过滤掉未收到函数名的空碎片
  const toolCalls: ChatToolCall[] = [...toolAcc.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, item], index) => ({
      id: item.id || `call_${index + 1}`,
      name: item.name,
      arguments: item.arguments,
    }))
    .filter((item) => Boolean(item.name));

  const completion: ChatCompletion = {
    content,
    ...(thinking.trim() ? { thinking } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(finishReason ? { finishReason } : {}),
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
  };
  options.onWireResponse?.({
    ok: true,
    status: response.status,
    contentType: rawContentType,
    stream: true,
    durationMs: Math.max(1, Date.now() - started),
    sseChunkCount,
    completion,
  });
  return completion;
}
