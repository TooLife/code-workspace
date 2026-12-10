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
  tokensIn?: number;
  tokensOut?: number;
};

export type StreamChatOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  temperature?: number;
  maxTokens?: number;
  tools?: unknown[];
  onThinkingDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
};

const endpoint = (baseUrl: string, route: string) => {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return base + (base.endsWith("/v1") ? "" : "/v1") + route;
};

type ToolCallAccumulator = { id: string; name: string; arguments: string };

type JsonCompletionBody = {
  choices?: Array<{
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
  const message = result.choices?.[0]?.message;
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
  extra?: { temperature?: number; max_tokens?: number; tools?: unknown[]; signal?: AbortSignal },
): Promise<ChatCompletion> {
  if (!settings.baseUrl || !settings.model) throw new Error("请先配置 AI 模型");
  if (!settings.apiKey) throw new Error("请先配置 AI 模型密钥");
  const timeoutSignal = AbortSignal.timeout(timeout);
  const signal = extra?.signal ? AbortSignal.any([extra.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(endpoint(settings.baseUrl, "/chat/completions"), {
    method: "POST",
    headers: { Authorization: "Bearer " + settings.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: settings.model,
      messages,
      stream: false,
      ...(extra?.temperature === undefined ? {} : { temperature: extra.temperature }),
      ...(extra?.max_tokens === undefined ? {} : { max_tokens: extra.max_tokens }),
      ...(extra?.tools?.length ? { tools: extra.tools } : {}),
    }),
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    throw new Error(
      "模型网关请求失败（HTTP " +
        response.status +
        "），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议",
    );
  }
  const result = (await response.json()) as JsonCompletionBody;
  const parsed = parseJsonCompletion(result);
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
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const response = await fetch(endpoint(settings.baseUrl, "/chat/completions"), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + settings.apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: settings.model,
      messages,
      stream: true,
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.tools?.length ? { tools: options.tools } : {}),
    }),
    redirect: "error",
    signal,
  });

  if (!response.ok) {
    throw new Error(
      `模型网关请求失败（HTTP ${response.status}），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议`,
    );
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !response.body) {
    const json = (await response.json()) as JsonCompletionBody;
    return parseJsonCompletion(json, options);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let content = "";
  let thinking = "";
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
    if (typeof chunk.usage?.prompt_tokens === "number") tokensIn = chunk.usage.prompt_tokens;
    if (typeof chunk.usage?.completion_tokens === "number") {
      tokensOut = chunk.usage.completion_tokens;
    }
    const delta = chunk.choices?.[0]?.delta;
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

  return {
    content,
    ...(thinking.trim() ? { thinking } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
  };
}
