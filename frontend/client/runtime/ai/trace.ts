import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 单条轨迹正文上限，避免一次工具结果撑爆本机文件。 */
const MAX_BODY = 20_000;

export type TraceDraft =
  | {
      type: "prompt";
      model: string;
      system: string;
      user: string;
      tokensIn?: number;
      systemHash?: string;
    }
  | {
      type: "thinking";
      content: string;
    }
  | {
      type: "tool";
      name: string;
      args: Record<string, unknown>;
      result: unknown;
      resultSummary: string;
      durationMs: number;
    }
  | {
      type: "response";
      content: string;
      tokensOut?: number;
      parsed?: boolean;
    }
  | { type: "error"; message: string };

export type TraceStep = TraceDraft & { seq: number; at: string };

export function redactLocalPaths(text: string, paths: string[]) {
  const ordered = [...new Set(paths.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  );
  return ordered.reduce((value, item) => value.split(item).join("[本机目录]"), text);
}

export function summarizeToolResult(value: unknown): string {
  if (value && typeof value === "object" && "error" in value)
    return "拒绝：" + String((value as { error: unknown }).error).slice(0, 80);
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const first = list[0] as { sha?: string; path?: string } | undefined;
  const hint = first?.sha ? String(first.sha).slice(0, 7) : first?.path ? String(first.path) : "";
  return list.length + " 条" + (hint ? "，首条 " + hint : "");
}

export function systemHash(prompt: string) {
  return createHash("sha256").update(prompt).digest("hex");
}

function clip(value: string) {
  return value.length > MAX_BODY ? value.slice(0, MAX_BODY) + "\n…(已截断)" : value;
}

function clipJson(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return text.length <= MAX_BODY ? value : text.slice(0, MAX_BODY) + "\n…(已截断)";
}

export function openTrace(file: string, secretPaths: string[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 同一次审查内逐步追加；新一次审查整份覆盖，避免轨迹里留下上一轮步骤。
  fs.writeFileSync(file, "", { mode: 0o600 });
  const tools: string[] = [];
  let seq = 0;
  const write = (step: TraceDraft) => {
    seq += 1;
    if (step.type === "tool") tools.push(step.name);
    const body =
      step.type === "prompt"
        ? { ...step, system: clip(step.system), user: clip(step.user) }
        : step.type === "thinking" || step.type === "response"
          ? { ...step, content: clip(step.content) }
          : step.type === "tool"
            ? { ...step, result: clipJson(step.result) }
            : step;
    const line = redactLocalPaths(
      JSON.stringify({ seq, at: new Date().toISOString(), ...body }),
      secretPaths,
    );
    fs.appendFileSync(file, line + "\n");
    fs.chmodSync(file, 0o600);
  };
  return {
    write,
    tools: () => tools,
    steps: () => seq,
  };
}
