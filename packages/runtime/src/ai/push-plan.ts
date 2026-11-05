export type AiSettings = { baseUrl: string; model: string; apiKey: string };

export type PushPlanSource = {
  projectName: string;
  versionName: string;
  versionType: string;
  releaseDate: string | null;
  requirements: Array<{ key: string; title: string; contentMd?: string }>;
  repositories: Array<{ alias: string; branches: string[] }>;
};

export type PushPlanSuggestion = { wiki: string; scripts: string; configs: string };

const endpoint = (baseUrl: string, route: string) => {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return base + (base.endsWith("/v1") ? "" : "/v1") + route;
};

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

/**
 * The assistant talks to whatever OpenAI-compatible gateway the user configured. Nothing about
 * the gateway is shipped with the app, so a wrong address or model must surface as its own error
 * rather than an empty suggestion.
 */
export async function completeChat(
  settings: AiSettings,
  messages: ChatMessage[],
  timeout = 90_000,
  extra?: { temperature?: number; max_tokens?: number; tools?: unknown[] },
): Promise<ChatCompletion> {
  if (!settings.baseUrl || !settings.model) throw new Error("请先配置 AI 模型");
  if (!settings.apiKey) throw new Error("请先配置 AI 模型密钥");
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
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok)
    throw new Error(
      "模型网关请求失败（HTTP " +
        response.status +
        "），请检查地址、密钥与模型权限是否兼容 Chat Completions 协议",
    );
  const result = (await response.json()) as {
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
  const message = result.choices?.[0]?.message;
  const toolCalls = (message?.tool_calls || [])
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
  if (!toolCalls.length && !content.trim())
    throw new Error("模型未返回有效文本，请确认网关兼容 Chat Completions 协议");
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

const SYSTEM_PROMPT = [
  "你是发布交接文档的整理助手。思考与说明使用简体中文；摘录保持原文。",
  "用户给出一个版本的需求清单、仓库分支和需求正文。",
  "请只输出一个 JSON 对象，不要输出解释、不要使用 markdown 代码块，字段如下：",
  '{"wiki": string, "scripts": string, "configs": string}',
  "- wiki：需求正文中出现过的 wiki / 文档链接，每行一个；没有就输出空字符串。",
  "- scripts：需要执行的 SQL（MySQL、MongoDB、PostgreSQL）脚本；按数据库分节，原文照录，没有就输出空字符串。",
  "- configs：需要修改或新增的配置项（配置中心、环境变量、开关、定时任务等），逐条列出；没有就输出空字符串。",
  "严禁编造需求正文里没有出现的脚本、配置和链接。不确定就留空。",
].join("\n");

export function pushPlanPrompt(source: PushPlanSource): string {
  const requirements = source.requirements.length
    ? source.requirements
        .map(
          (item) =>
            "### 【" +
            item.key +
            "】" +
            item.title +
            "\n" +
            (item.contentMd?.trim() || "（正文为空）"),
        )
        .join("\n\n")
    : "（本版本没有关联需求）";
  const repositories = source.repositories.length
    ? source.repositories
        .map((repository) => "- " + repository.alias + "：" + repository.branches.join("、"))
        .join("\n")
    : "（没有关联仓库）";
  return [
    "版本信息",
    "项目名称：" + source.projectName,
    "版本号：" + source.versionName,
    "版本类型：" + source.versionType,
    "发版日期：" + (source.releaseDate || "待定"),
    "",
    "仓库与分支",
    repositories,
    "",
    "需求正文",
    requirements,
  ].join("\n");
}

/** Models wrap JSON in prose or a fence often enough that parsing cannot assume a bare object. */
export function parsePushPlanSuggestion(content: string): PushPlanSuggestion {
  const start = content.indexOf("{"),
    end = content.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型返回内容不是 JSON，请重试或更换模型");
  let value: unknown;
  try {
    value = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new Error("模型返回内容不是合法 JSON，请重试或更换模型");
  }
  const record = (value ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "");
  return {
    wiki: text("wiki").trim(),
    scripts: text("scripts").trim(),
    configs: text("configs").trim(),
  };
}

export async function suggestPushPlan(
  settings: AiSettings,
  source: PushPlanSource,
): Promise<PushPlanSuggestion> {
  const { content } = await completeChat(settings, [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: pushPlanPrompt(source) },
  ]);
  return parsePushPlanSuggestion(content);
}
