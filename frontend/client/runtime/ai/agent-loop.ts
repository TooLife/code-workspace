import { estimateTokens } from "./context-usage.ts";
import {
  completeChat,
  type AiSettings,
  type ChatMessage,
  type ChatToolCall,
} from "./llm-client.ts";
import { summarizeToolResult, systemHash, type TraceDraft } from "./trace.ts";

export type AgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
};

export type LoopStop = "rounds" | "tokens" | "timeout";

export type LoopBudget = {
  /** 已消耗的估算或实测 token。网关返回 usage 时用 usage，否则使用统一 BPE 估算。 */
  tokens: number;
  deadline: number;
  toolRounds: number;
  maxTokens?: number;
  maxToolRounds?: number;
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
  onStep?: (event: AgentLoopStepEvent) => void;
  signal?: AbortSignal;
}): Promise<{ content: string; stop?: LoopStop }> {
  const maxTokens = options.budget.maxTokens ?? MAX_TOKENS;
  const maxToolRounds = options.budget.maxToolRounds ?? MAX_TOOL_ROUNDS;
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];
  options.budget.tokens += estimateTokens(options.system) + estimateTokens(options.user);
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
    if (options.signal?.aborted) throw new Error("任务已取消");
    const remaining = options.budget.deadline - Date.now();
    if (remaining <= 0) return { content, stop: "timeout" };
    if (options.budget.tokens >= maxTokens) return { content, stop: "tokens" };
    const forced = failed >= MAX_TOOL_FAILURES || options.budget.toolRounds >= maxToolRounds;
    const completion = await completeChat(
      options.settings,
      messages,
      remaining,
      forced
        ? { temperature: 0, signal: options.signal }
        : { temperature: 0, tools: toolSchema(options.tools), signal: options.signal },
    );
    options.budget.tokens +=
      completion.tokensIn ?? estimateTokens(JSON.stringify(messages).slice(-4000));
    options.budget.tokens += completion.tokensOut ?? estimateTokens(completion.content);
    content = completion.content;
    if (completion.thinking?.trim()) {
      options.trace({ type: "thinking", content: completion.thinking });
      options.onStep?.({ kind: "thinking", content: completion.thinking });
    }
    if (forced || !completion.toolCalls?.length) {
      if (!content.trim() && options.budget.toolRounds >= maxToolRounds) {
        return { content, stop: "rounds" };
      }
      if (content.trim()) {
        options.trace({
          type: "response",
          content,
          tokensOut: completion.tokensOut,
          parsed: true,
        });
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
    }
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
      let errMsg = "";
      try {
        args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        options.onStep?.({ kind: "tool_start", name: call.name, args });
        const tool = tools.get(call.name);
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
      // 单条工具结果的字符上限，与提交明细单条上限一致，避免工具输出占满 token 预算。
      const body = JSON.stringify(result).slice(0, 6000);
      answered.set(key, body);
      messages.push({ role: "tool", tool_call_id: call.id, content: body });
    }
  }
}
