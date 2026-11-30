import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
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

function dump(value: unknown) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

type TraceTurn = {
  key: string;
  thinking: string;
  response: string;
  tools: TraceStep[];
  errors: string[];
};

function groupTurns(steps: TraceStep[]) {
  const turns: TraceTurn[] = [];
  let prompt: TraceStep | undefined;
  let thinking = "";
  let response = "";
  let tools: TraceStep[] = [];
  let errors: string[] = [];
  const flush = () => {
    if (!thinking && !response && !tools.length && !errors.length) return;
    turns.push({
      key: String(tools[0]?.seq ?? turns.length),
      thinking,
      response,
      tools,
      errors,
    });
    thinking = "";
    response = "";
    tools = [];
    errors = [];
  };
  for (const step of steps) {
    if (step.type === "prompt") prompt = step;
    else if (step.type === "thinking") {
      if (thinking || response || tools.length || errors.length) flush();
      thinking = step.content || "";
    } else if (step.type === "response") response = step.content || "";
    else if (step.type === "tool") tools.push(step);
    else if (step.type === "error" && step.message) errors.push(step.message);
  }
  flush();
  return { prompt, turns };
}

function toolLabel(name?: string) {
  return (name || "tool").replaceAll("_", " ");
}

function Reasoning({ text }: { text: string }) {
  return (
    <div className="agent-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}

function Prose({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return (
    <p className="agent-prose">
      {parts.map((part, index) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2)
          return <code key={index}>{part.slice(1, -1)}</code>;
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4)
          return <strong key={index}>{part.slice(2, -2)}</strong>;
        return <span key={index}>{part}</span>;
      })}
    </p>
  );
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
  const [openTool, setOpenTool] = useState<number | null>(null);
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
          <Dialog.Title>处理过程</Dialog.Title>
          <Dialog.Description className="agent-trace-description">
            工具调用与推理过程。
          </Dialog.Description>
          {trace.isLoading && <p className="ir-note">正在读取处理过程…</p>}
          {trace.error && <p role="alert">{(trace.error as Error).message}</p>}
          {trace.data && trace.data.steps.length === 0 && (
            <p className="ir-note">{live ? "正在记录处理过程…" : "尚无处理明细"}</p>
          )}
          {trace.data && trace.data.steps.length > 0 && (
            <TraceBody
              steps={trace.data.steps}
              openTool={openTool}
              onToggleTool={(seq) => setOpenTool((current) => (current === seq ? null : seq))}
            />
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

function TraceBody({
  steps,
  openTool,
  onToggleTool,
}: {
  steps: TraceStep[];
  openTool: number | null;
  onToggleTool: (seq: number) => void;
}) {
  const { prompt, turns } = groupTurns(steps);
  const openStep = steps.find((step) => step.seq === openTool);
  return (
    <div className="agent-trace-body">
      {turns.map((turn, index) => (
        <section className="agent-turn" key={turn.key + ":" + index}>
          {turn.tools.length > 0 && (
            <div className="agent-tool-row">
              {turn.tools.map((step, toolIndex) => {
                const seq = step.seq ?? toolIndex;
                const failed = toolFailed(step.result);
                return (
                  <button
                    key={seq}
                    type="button"
                    className={"agent-tool-pill" + (failed ? " fail" : "")}
                    aria-expanded={openTool === seq}
                    onClick={() => onToggleTool(seq)}
                  >
                    <span className="agent-tool-mark" aria-hidden="true">
                      {failed ? "✕" : "✓"}
                    </span>
                    <span className="agent-tool-name">{toolLabel(step.name)}</span>
                    <span className="agent-tool-chevron" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
          {openStep && turn.tools.some((step) => step.seq === openTool) && (
            <div className="agent-tool-detail">
              <h5>输入</h5>
              <pre>{dump(openStep.args)}</pre>
              <h5>输出</h5>
              <pre>{dump(openStep.result ?? openStep.resultSummary)}</pre>
            </div>
          )}
          {turn.thinking && (
            <details
              className="agent-reasoning"
              ref={(node) => {
                if (node && index === turns.length - 1 && !node.dataset.opened) {
                  node.open = true;
                  node.dataset.opened = "1";
                }
              }}
            >
              <summary>推理过程</summary>
              <Reasoning text={turn.thinking} />
            </details>
          )}
          {turn.response && <Prose text={turn.response} />}
          {turn.errors.map((message) => (
            <p className="agent-turn-error" role="alert" key={message}>
              {message}
            </p>
          ))}
        </section>
      ))}
      {prompt && (
        <details className="agent-prompt">
          <summary>发送内容{prompt.model ? " · " + prompt.model : ""}</summary>
          <h5>系统提示</h5>
          <pre>{prompt.system || ""}</pre>
          <h5>用户内容</h5>
          <pre>{prompt.user || ""}</pre>
        </details>
      )}
    </div>
  );
}
