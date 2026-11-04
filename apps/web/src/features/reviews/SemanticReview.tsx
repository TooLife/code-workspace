import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { localApi } from "../assistant/controller.ts";

type TraceStep = {
  seq?: number;
  at?: string;
  type?: string;
  model?: string;
  system?: string;
  user?: string;
  content?: string;
  name?: string;
  args?: unknown;
  result?: unknown;
  resultSummary?: string;
  durationMs?: number;
  message?: string;
};

const STEP_TITLE: Record<string, string> = {
  prompt: "发送内容",
  thinking: "思考内容",
  tool: "工具调用",
  response: "输出内容",
  error: "错误",
};

function dump(value: unknown) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function AgentTraceDialog({
  runId,
  open,
  onOpenChange,
  live = false,
}: {
  runId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  live?: boolean;
}) {
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const trace = useQuery({
    queryKey: ["ai-trace", runId, live],
    enabled: open && Boolean(runId),
    queryFn: () => localApi<{ steps: TraceStep[] }>("/reviews/" + runId + "/ai-trace"),
    refetchInterval: open && live ? 1500 : false,
  });
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay agent-trace-overlay" />
        <Dialog.Content className="dialog-content agent-trace-dialog">
          <Dialog.Title>处理明细</Dialog.Title>
          <Dialog.Description>发送内容、思考内容、工具调用与输出内容。</Dialog.Description>
          {trace.isLoading && <p className="ir-note">正在读取处理明细…</p>}
          {trace.error && <p role="alert">{(trace.error as Error).message}</p>}
          {trace.data && (
            <ol className="agent-trace-steps">
              {trace.data.steps.map((step, index) => (
                <TraceStepView
                  key={String(step.seq ?? index)}
                  step={step}
                  expanded={Boolean(expanded[step.seq ?? index])}
                  onToggle={() =>
                    setExpanded((current) => ({
                      ...current,
                      [step.seq ?? index]: !current[step.seq ?? index],
                    }))
                  }
                />
              ))}
            </ol>
          )}
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button type="button">关闭</button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function toolFailed(result: unknown) {
  return Boolean(result && typeof result === "object" && "error" in result && result.error);
}

function formatArgs(args: unknown) {
  if (!args || typeof args !== "object") return "{}";
  const parts = Object.entries(args as Record<string, unknown>).map(([key, value]) =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? key + ":" + value
      : key + ":" + JSON.stringify(value),
  );
  return "{" + parts.join(", ") + "}";
}

function TraceStepView({
  step,
  expanded,
  onToggle,
}: {
  step: TraceStep;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (step.type === "tool") {
    const failed = toolFailed(step.result);
    return (
      <li>
        <button
          type="button"
          className={"agent-tool-tag " + (failed ? "fail" : "ok")}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span aria-hidden="true">{failed ? "✕" : "✓"}</span>
          <code>{(step.name || "tool") + "(" + formatArgs(step.args) + ")"}</code>
        </button>
        {expanded && (
          <>
            <h5>输入</h5>
            <pre>{dump(step.args)}</pre>
            <h5>输出</h5>
            <pre>{dump(step.result ?? step.resultSummary)}</pre>
          </>
        )}
      </li>
    );
  }
  return (
    <li>
      <header>
        <strong>{STEP_TITLE[String(step.type)] || String(step.type || "步骤")}</strong>
        {step.model ? <span>{step.model}</span> : null}
      </header>
      {step.type === "prompt" && (
        <>
          <h5>系统提示</h5>
          <pre>{step.system || ""}</pre>
          <h5>用户内容</h5>
          <pre>{step.user || ""}</pre>
        </>
      )}
      {step.type === "thinking" && <pre>{step.content || ""}</pre>}
      {step.type === "response" && <pre>{step.content || ""}</pre>}
      {step.type === "error" && <pre>{step.message || ""}</pre>}
    </li>
  );
}
