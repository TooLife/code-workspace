export type AiSettings = { baseUrl: string; model: string; apiKey: string };

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
};

export type ChatToolCall = { id: string; name: string; arguments: string };

export type ChatCompletion = {
  content: string;
  thinking?: string;
  toolCalls?: ChatToolCall[];
  finishReason?: string;
  tokensIn?: number;
  tokensOut?: number;
};

export type LlmWireRequest = {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: Record<string, unknown>;
  timeoutMs: number;
};

export type LlmWireResponse = {
  ok: boolean;
  status: number;
  contentType: string;
  stream: boolean;
  durationMs: number;
  sseChunkCount?: number;
  completion?: ChatCompletion;
  rawJson?: unknown;
  error?: string;
};

export type StreamChatOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  tools?: unknown[];
  onThinkingDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
  onWireRequest?: (req: LlmWireRequest) => void;
  onWireResponse?: (res: LlmWireResponse) => void;
};

const endpoint = (baseUrl: string, route: string) => {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return base + (base.endsWith("/v1") ? "" : "/v1") + route;
};

type ToolCallAccumulator = { id: string; name: string; arguments: string };

type JsonCompletionBody = {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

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
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

function parseJsonCompletion(
  result: JsonCompletionBody,
  options?: StreamChatOptions,
): ChatCompletion {
  const choice = result.choices?.[0];
  const message = choice?.message;
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
  const toolCalls: ChatToolCall[] = (message?.tool_calls || [])
    .filter((call) => call.id && call.function?.name)
    .map((call) => ({
      id: String(call.id),
      name: String(call.function?.name),
      arguments: String(call.function?.arguments || ""),
    }));
  const content = typeof message?.content === "string" ? message.content : "";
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
 * Non-streaming Chat Completions call against the user-configured OpenAI-compatible gateway.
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
    onWireRequest?: (req: LlmWireRequest) => void;
    onWireResponse?: (res: LlmWireResponse) => void;
  },
): Promise<ChatCompletion> {
  if (!settings.baseUrl || !settings.model) throw new Error("请先配置 AI 模型");
  if (!settings.apiKey) throw new Error("请先配置 AI 模型密钥");
  const timeoutSignal = AbortSignal.timeout(timeout);
  const signal = extra?.signal ? AbortSignal.any([extra.signal, timeoutSignal]) : timeoutSignal;
  const url = endpoint(settings.baseUrl, "/chat/completions");
  const headers: Record<string, string> = {
    Authorization: "Bearer " + settings.apiKey,
    "Content-Type": "application/json",
  };
  const body: Record<string, unknown> = {
    model: settings.model,
    messages,
    stream: false,
    ...(extra?.temperature === undefined ? {} : { temperature: extra.temperature }),
    ...(extra?.max_tokens === undefined ? {} : { max_tokens: extra.max_tokens }),
    ...(extra?.tools?.length ? { tools: extra.tools } : {}),
  };
  const started = Date.now();
  extra?.onWireRequest?.({ url, method: "POST", headers, body, timeoutMs: timeout });

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch (failure) {
    const errMsg = failure instanceof Error ? failure.message : "网络请求失败";
    extra?.onWireResponse?.({
      ok: false,
      status: 0,
      contentType: "",
      stream: false,
      durationMs: Math.max(1, Date.now() - started),
      error: errMsg,
    });
    throw failure;
  }

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const errMsg =
      "模型网关请求失败（HTTP " +
      response.status +
      "），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议";
    extra?.onWireResponse?.({
      ok: false,
      status: response.status,
      contentType,
      stream: false,
      durationMs: Math.max(1, Date.now() - started),
      error: errMsg,
    });
    throw new Error(errMsg);
  }
  const result = (await response.json()) as JsonCompletionBody;
  const parsed = parseJsonCompletion(result);
  extra?.onWireResponse?.({
    ok: true,
    status: response.status,
    contentType,
    stream: false,
    durationMs: Math.max(1, Date.now() - started),
    completion: parsed,
    rawJson: result,
  });
  if (!parsed.toolCalls?.length && !parsed.content.trim()) {
    throw new Error("模型未返回有效文本，请确认网关兼容 Chat Completions 协议");
  }
  return parsed;
}

/**
 * Streaming Chat Completions call with automatic JSON fallback for non-SSE gateways.
 */
export async function streamChatCompletion(
  settings: AiSettings,
  messages: ChatMessage[],
  options: StreamChatOptions = {},
): Promise<ChatCompletion> {
  if (!settings.baseUrl || !settings.model) throw new Error("请先配置 AI 模型");
  if (!settings.apiKey) throw new Error("请先配置 AI 模型密钥");
  const timeoutMs = options.timeoutMs ?? 120_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const url = endpoint(settings.baseUrl, "/chat/completions");
  const headers: Record<string, string> = {
    Authorization: "Bearer " + settings.apiKey,
    "Content-Type": "application/json",
  };
  const body: Record<string, unknown> = {
    model: settings.model,
    messages,
    stream: true,
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.tools?.length ? { tools: options.tools } : {}),
  };
  const started = Date.now();
  options.onWireRequest?.({ url, method: "POST", headers, body, timeoutMs });

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
  } catch (failure) {
    const errMsg = failure instanceof Error ? failure.message : "网络请求失败";
    options.onWireResponse?.({
      ok: false,
      status: 0,
      contentType: "",
      stream: true,
      durationMs: Math.max(1, Date.now() - started),
      error: errMsg,
    });
    throw failure;
  }

  const rawContentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const errMsg = `模型网关请求失败（HTTP ${response.status}），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议`;
    options.onWireResponse?.({
      ok: false,
      status: response.status,
      contentType: rawContentType,
      stream: true,
      durationMs: Math.max(1, Date.now() - started),
      error: errMsg,
    });
    throw new Error(errMsg);
  }

  const contentType = rawContentType.toLowerCase();
  if (!contentType.includes("text/event-stream") || !response.body) {
    const json = (await response.json()) as JsonCompletionBody;
    const parsed = parseJsonCompletion(json, options);
    options.onWireResponse?.({
      ok: true,
      status: response.status,
      contentType: rawContentType,
      stream: false,
      durationMs: Math.max(1, Date.now() - started),
      completion: parsed,
      rawJson: json,
    });
    return parsed;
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
  const toolAcc = new Map<number, ToolCallAccumulator>();

  function processLine(rawLine: string) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: SseChunk;
    try {
      chunk = JSON.parse(payload) as SseChunk;
    } catch {
      return;
    }
    sseChunkCount += 1;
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
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === "number" ? tc.index : 0;
        const current = toolAcc.get(idx) ?? { id: "", name: "", arguments: "" };
        if (tc.id) current.id = tc.id;
        if (tc.function?.name) current.name += tc.function.name;
        if (tc.function?.arguments) current.arguments += tc.function.arguments;
        toolAcc.set(idx, current);
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      processLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) processLine(buffer);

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
