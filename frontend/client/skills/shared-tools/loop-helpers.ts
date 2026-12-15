import type { AgentLoopStepEvent, ChatAgentStep } from "../../runtime/index.ts";
import type { SkillStepEmitter } from "../types.ts";

export interface LoopStepForwarderOptions {
  idPrefix: string;
  subtitle: string;
  title: (name: string, args: Record<string, unknown>) => string;
  kind?: (name: string) => ChatAgentStep["kind"];
  summary?: (name: string, args: Record<string, unknown>) => string;
  detailMaxChars?: number;
  includeArgsInDetail?: boolean;
}

function safeSerialize(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * Forwards `runAgentLoop` tool events to `SkillStepEmitter` using a FIFO queue per
 * `(name, args)` key so identical concurrent/sequential tool calls never overwrite each other.
 */
export function createLoopStepForwarder(
  emitStep: SkillStepEmitter,
  options: LoopStepForwarderOptions,
): (event: AgentLoopStepEvent) => void {
  let stepSeq = 0;
  const pending = new Map<string, ChatAgentStep[]>();
  const detailMaxChars = options.detailMaxChars ?? 3000;
  const includeArgsInDetail = options.includeArgsInDetail ?? true;

  return (event: AgentLoopStepEvent) => {
    if (event.kind === "tool_start") {
      stepSeq += 1;
      const serializedArgs = safeSerialize(event.args);
      const step: ChatAgentStep = {
        id: `${options.idPrefix}-${stepSeq}`,
        kind: options.kind ? options.kind(event.name) : "tool",
        title: options.title(event.name, event.args),
        subtitle: options.subtitle,
        tool_name: event.name,
        duration_ms: 0,
        status: "running",
        summary: options.summary ? options.summary(event.name, event.args) : serializedArgs,
        detail: "",
      };
      const key = `${event.name}:${serializedArgs}`;
      const queue = pending.get(key) ?? [];
      queue.push(step);
      pending.set(key, queue);
      emitStep.start(step);
    } else if (event.kind === "tool_done") {
      const key = `${event.name}:${safeSerialize(event.args)}`;
      const queue = pending.get(key);
      const prev = queue?.shift();
      if (queue && queue.length === 0) pending.delete(key);
      if (!prev) return;
      const detailPayload = includeArgsInDetail
        ? { args: event.args, result: event.result }
        : event.result;
      const rawDetail = (() => {
        try {
          return JSON.stringify(detailPayload, null, 2) ?? "";
        } catch {
          return "";
        }
      })();
      emitStep.done({
        ...prev,
        duration_ms: event.durationMs,
        status: event.error ? "error" : "completed",
        summary: event.error || event.summary,
        detail: rawDetail.slice(0, detailMaxChars),
      });
    }
  };
}

function stripJsonFence(content: string): string {
  return content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
}

/** Extracts the outermost JSON object from free-form model output, returning null on failure. */
export function extractJsonObject(content: string): Record<string, unknown> | null {
  const cleaned = stripJsonFence(content);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Strict JSON object extraction preserving standard Chinese validation errors for callers. */
export function parseJsonObjectStrict(content: string): Record<string, unknown> {
  const cleaned = stripJsonFence(content);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型返回内容不是 JSON，请重试或更换模型");
  let value: unknown;
  try {
    value = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new Error("模型返回内容不是合法 JSON，请重试或更换模型");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("模型返回内容不是合法 JSON，请重试或更换模型");
  }
  return value as Record<string, unknown>;
}
