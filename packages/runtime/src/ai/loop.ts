import { completeChat, type AiSettings, type ChatMessage, type ChatToolCall } from "./push-plan.ts";
import { summarizeToolResult, systemHash, type TraceDraft } from "./trace.ts";

export type AgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
};

export type LoopStop = "rounds" | "tokens" | "timeout";

export type LoopBudget = {
  /** 已消耗的估算 token。网关返回 usage 时用 usage，否则按字符数 / 4 估算。 */
  tokens: number;
  deadline: number;
  toolRounds: number;
};

/** 一次审查里成功取数的上限。参数被拒绝的调用不计入。多仓库 Staging 比对需要多次 list_range_commits。 */
export const MAX_TOOL_ROUNDS = 200;
/** 同一仓库参数错误的次数。达到后不再提供工具，要求按已有输入作答。 */
export const MAX_TOOL_FAILURES = 6;
/** 一次审查的 token 预算。超出后停止，不继续请求网关。 */
export const MAX_TOKENS = 80_000;
/** 一次审查的墙钟上限，毫秒。 */
export const MAX_DURATION_MS = 300_000;

const estimate = (text: string) => Math.ceil(text.length / 4);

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
}): Promise<{ content: string; stop?: LoopStop }> {
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];
  options.budget.tokens += estimate(options.system) + estimate(options.user);
  options.trace({
    type: "prompt",
    model: options.settings.model,
    system: options.system,
    user: options.user,
    tokensIn: options.budget.tokens,
    systemHash: systemHash(options.system),
  });
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));
  let content = "";
  let failed = 0;
  while (true) {
    const remaining = options.budget.deadline - Date.now();
    if (remaining <= 0) return { content, stop: "timeout" };
    if (options.budget.tokens >= MAX_TOKENS) return { content, stop: "tokens" };
    const forced = failed >= MAX_TOOL_FAILURES || options.budget.toolRounds >= MAX_TOOL_ROUNDS;
    const completion = await completeChat(
      options.settings,
      messages,
      remaining,
      forced ? { temperature: 0 } : { temperature: 0, tools: toolSchema(options.tools) },
    );
    options.budget.tokens += completion.tokensIn ?? estimate(JSON.stringify(messages).slice(-4000));
    options.budget.tokens += completion.tokensOut ?? estimate(completion.content);
    content = completion.content;
    if (completion.thinking?.trim())
      options.trace({ type: "thinking", content: completion.thinking });
    if (forced || !completion.toolCalls?.length) {
      if (!content.trim() && options.budget.toolRounds >= MAX_TOOL_ROUNDS)
        return { content, stop: "rounds" };
      if (content.trim())
        options.trace({
          type: "response",
          content,
          tokensOut: completion.tokensOut,
          parsed: true,
        });
      return { content };
    }
    if (content.trim())
      options.trace({
        type: "response",
        content,
        tokensOut: completion.tokensOut,
        parsed: false,
      });
    messages.push(assistantMessage(content, completion.toolCalls));
    const answered = new Map<string, string>();
    for (const call of completion.toolCalls) {
      const key = call.name + "\n" + call.arguments;
      const duplicate = answered.get(key);
      if (duplicate !== undefined) {
        messages.push({ role: "tool", tool_call_id: call.id, content: duplicate });
        continue;
      }
      const started = Date.now();
      let args: Record<string, unknown> = {};
      let result: unknown;
      try {
        args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        const tool = tools.get(call.name);
        if (!tool) throw new Error("未知工具");
        result = await tool.execute(args);
      } catch (error) {
        result = { error: error instanceof Error ? error.message : "工具调用失败" };
      }
      const rejected = Boolean(result && typeof result === "object" && "error" in result);
      if (rejected) failed += 1;
      else if (options.budget.toolRounds < MAX_TOOL_ROUNDS) options.budget.toolRounds += 1;
      options.trace({
        type: "tool",
        name: call.name,
        args,
        result,
        resultSummary: summarizeToolResult(result),
        durationMs: Date.now() - started,
      });
      // 单条工具结果的字符上限，与提交明细单条上限一致，避免工具输出占满 token 预算。
      const body = JSON.stringify(result).slice(0, 6000);
      answered.set(key, body);
      messages.push({ role: "tool", tool_call_id: call.id, content: body });
    }
  }
}
