import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Loader2,
  Plug,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatStep } from "../../api/chat.ts";
import { ChatSubAgentCardList, type SubAgentInspectTarget } from "./ChatSubAgentCard.tsx";

type ResolvedStepKind = "thinking" | "tool" | "mcp";

type ParsedToolDetail = {
  args?: Record<string, unknown>;
  result?: unknown;
  error?: string;
  raw?: string;
};

function SparkleGlyph({ running }: { running: boolean }) {
  return (
    <svg
      className={"chat-trace-sparkle" + (running ? " is-running" : "")}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M8 1.25C8.55 4.8 11.2 7.45 14.75 8C11.2 8.55 8.55 11.2 8 14.75C7.45 11.2 4.8 8.55 1.25 8C4.8 7.45 7.45 4.8 8 1.25Z"
        fill="currentColor"
      />
    </svg>
  );
}

function formatDuration(ms: number): string {
  if (!ms || ms < 100) return "<0.1s";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = ms / 1000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

function formatDurationPhrase(ms: number): string {
  if (!ms || ms < 1000) return "不足 1 秒";
  const seconds = ms / 1000;
  return seconds >= 10 ? `${Math.round(seconds)} 秒` : `${seconds.toFixed(1)} 秒`;
}

function resolveStepKind(step: ChatStep): ResolvedStepKind {
  if (step.kind === "mcp") return "mcp";
  if (step.server_name) return "mcp";
  if (/^mcp(?:__|\s|[:/·]|$)/i.test(step.tool_name || "")) return "mcp";
  if (/^mcp(?:\s|[:/·]|$)/i.test(step.subtitle || "")) return "mcp";
  if (step.kind === "tool") return "tool";
  return "thinking";
}

function parseToolDetail(detail: string): ParsedToolDetail {
  const trimmed = detail.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if ("args" in parsed || "result" in parsed || "error" in parsed) {
        return {
          args:
            parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
              ? (parsed.args as Record<string, unknown>)
              : undefined,
          result: "result" in parsed ? parsed.result : undefined,
          error: typeof parsed.error === "string" ? parsed.error : undefined,
        };
      }
      return { args: parsed };
    }
  } catch {
    // Non-JSON detail falls back to raw text.
  }
  return { raw: trimmed };
}

function formatInlineArgs(args?: Record<string, unknown>): string {
  if (!args) return "";
  const entries = Object.entries(args).filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  if (!entries.length) return "";
  const parts = entries.slice(0, 2).map(([key, value]) => {
    const rendered =
      typeof value === "string"
        ? value.length > 26
          ? value.slice(0, 26) + "…"
          : value
        : Array.isArray(value)
          ? `[${value.length}]`
          : typeof value === "object"
            ? "{…}"
            : String(value);
    return `${key}=${rendered}`;
  });
  return entries.length > 2 ? `${parts.join(", ")} +${entries.length - 2}` : parts.join(", ");
}

function extractMcpTarget(step: ChatStep): { server: string; tool: string } {
  const rawTool = step.tool_name || "";
  const doubleUnder = rawTool.match(/^mcp__([^_][^:]*)__(.+)$/);
  if (doubleUnder) {
    return { server: step.server_name || doubleUnder[1], tool: doubleUnder[2] };
  }
  const colon = rawTool.match(/^([^:]+)::(.+)$/);
  if (colon) {
    return { server: step.server_name || colon[1], tool: colon[2] };
  }
  const server =
    step.server_name || step.subtitle.replace(/^mcp\s*[·:/-]?\s*/i, "").trim() || "mcp-server";
  return { server, tool: rawTool || step.title };
}

function StepStatusIcon({ kind, status }: { kind: ResolvedStepKind; status: ChatStep["status"] }) {
  if (status === "running") {
    return <Loader2 size={13} className="chat-step-spin" aria-hidden="true" />;
  }
  if (status === "error") {
    return <AlertCircle size={13} className="chat-trace-icon-error" aria-hidden="true" />;
  }
  if (kind === "mcp") {
    return <Plug size={13} className="chat-trace-icon-mcp" aria-hidden="true" />;
  }
  if (kind === "tool") {
    return <Wrench size={13} className="chat-trace-icon-tool" aria-hidden="true" />;
  }
  return <Check size={13} className="chat-trace-icon-check" aria-hidden="true" />;
}

function CopySnippetButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="chat-trace-copy-btn"
      aria-label="复制详情"
      onClick={(event) => {
        event.stopPropagation();
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          });
        }
      }}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
}

export function ChatStepTimeline({
  steps,
  streaming = false,
  onInspectSubAgent,
}: {
  steps: ChatStep[];
  streaming?: boolean;
  onInspectSubAgent?: (target: SubAgentInspectTarget) => void;
}) {
  const { mainSteps, subAgentSteps } = useMemo(() => {
    const main: ChatStep[] = [];
    const sub: ChatStep[] = [];
    for (const step of steps) {
      if (step.kind === "sub_agent") sub.push(step);
      else main.push(step);
    }
    return { mainSteps: main, subAgentSteps: sub };
  }, [steps]);

  const anySubRunning = subAgentSteps.some((step) => step.status === "running");
  const anyRunning =
    mainSteps.some((step) => step.status === "running") || (streaming && !anySubRunning);
  const [traceOpen, setTraceOpen] = useState(() => anyRunning);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const wasRunningRef = useRef(anyRunning);

  useEffect(() => {
    if (anyRunning && !wasRunningRef.current) {
      setTraceOpen(true);
    } else if (!anyRunning && wasRunningRef.current) {
      setTraceOpen(false);
    }
    wasRunningRef.current = anyRunning;
  }, [anyRunning]);

  const summary = useMemo(() => {
    let thinkingMs = 0;
    let totalMs = 0;
    let thinkingCount = 0;
    let toolCount = 0;
    let mcpCount = 0;
    let activeKind: ResolvedStepKind = "thinking";
    for (const step of mainSteps) {
      const kind = resolveStepKind(step);
      totalMs += step.duration_ms || 0;
      if (kind === "thinking") {
        thinkingCount += 1;
        thinkingMs += step.duration_ms || 0;
      } else if (kind === "mcp") {
        mcpCount += 1;
      } else {
        toolCount += 1;
      }
      if (step.status === "running") activeKind = kind;
    }
    const leadText = anyRunning
      ? activeKind === "mcp"
        ? "正在调用 MCP…"
        : activeKind === "tool"
          ? "正在调用工具…"
          : "正在思考…"
      : thinkingCount > 0
        ? `思考了 ${formatDurationPhrase(thinkingMs)}`
        : mcpCount > 0 && toolCount === 0
          ? `调用了 ${mcpCount} 次 MCP`
          : toolCount > 0 && mcpCount === 0
            ? `调用了 ${toolCount} 次工具`
            : `执行了 ${mainSteps.length} 个步骤`;

    const metaParts: string[] = [];
    if (!anyRunning) {
      if (thinkingCount > 0 && toolCount > 0) metaParts.push(`${toolCount} 次工具调用`);
      if (thinkingCount > 0 && mcpCount > 0) metaParts.push(`${mcpCount} 次 MCP 调用`);
      if (thinkingCount === 0 && toolCount > 0 && mcpCount > 0) {
        metaParts.push(`${toolCount} 次工具 · ${mcpCount} 次 MCP`);
      }
      if (thinkingCount === 0 && totalMs > 0) metaParts.push(formatDuration(totalMs));
    }
    return { leadText, metaText: metaParts.join(" · ") };
  }, [mainSteps, anyRunning]);

  if (!mainSteps.length && !subAgentSteps.length) return null;

  return (
    <>
      {mainSteps.length > 0 ? (
        <div
          className={
            "chat-trace" + (traceOpen ? " is-open" : "") + (anyRunning ? " is-running" : "")
          }
          aria-label="推理与工具执行步骤"
        >
          <button
            type="button"
            className="chat-trace-trigger"
            aria-expanded={traceOpen}
            onClick={() => setTraceOpen((current) => !current)}
          >
            <SparkleGlyph running={anyRunning} />
            <span className={"chat-trace-lead" + (anyRunning ? " is-shimmer" : "")}>
              {summary.leadText}
            </span>
            {summary.metaText ? <span className="chat-trace-meta">{summary.metaText}</span> : null}
            <span className="chat-trace-chevron" aria-hidden="true">
              {traceOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </span>
          </button>

          {traceOpen ? (
            <div className="chat-trace-rail">
              {mainSteps.map((step) => {
                const kind = resolveStepKind(step);
                const isOpen = Boolean(expanded[step.id]);
                const hasDetail = Boolean(step.detail?.trim());
                const toggle = () => {
                  if (!hasDetail) return;
                  setExpanded((current) => ({ ...current, [step.id]: !current[step.id] }));
                };

                if (kind === "thinking") {
                  return (
                    <div
                      key={step.id}
                      className={
                        "chat-trace-item is-thinking" +
                        (step.status === "error" ? " is-error" : "") +
                        (isOpen ? " is-expanded" : "")
                      }
                    >
                      <button
                        type="button"
                        className="chat-trace-row"
                        disabled={!hasDetail}
                        aria-expanded={hasDetail ? isOpen : undefined}
                        onClick={toggle}
                      >
                        <span className="chat-trace-glyph">
                          <StepStatusIcon kind="thinking" status={step.status} />
                        </span>
                        <span className="chat-trace-badge is-thinking">思考</span>
                        <span className="chat-trace-title">{step.title}</span>
                        {step.subtitle ? (
                          <span className="chat-trace-sub">{step.subtitle}</span>
                        ) : null}
                        <span className="chat-trace-duration">
                          {step.status === "running"
                            ? "思考中…"
                            : `for ${formatDuration(step.duration_ms)}`}
                        </span>
                        {hasDetail ? (
                          <span className="chat-trace-row-chevron" aria-hidden="true">
                            {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </span>
                        ) : null}
                      </button>
                      {!isOpen && step.summary ? (
                        <p className="chat-trace-thought-excerpt">{step.summary}</p>
                      ) : null}
                      {isOpen && hasDetail ? (
                        <div className="chat-trace-thought-body">
                          <p>{step.detail}</p>
                        </div>
                      ) : null}
                    </div>
                  );
                }

                const parsed = parseToolDetail(step.detail || "");
                const argsPreview = formatInlineArgs(parsed.args);
                const mcpTarget = kind === "mcp" ? extractMcpTarget(step) : null;
                const toolChipText =
                  kind === "mcp" && mcpTarget
                    ? `${mcpTarget.server} / ${mcpTarget.tool}`
                    : step.tool_name
                      ? argsPreview
                        ? `${step.tool_name}(${argsPreview})`
                        : step.tool_name
                      : argsPreview || step.subtitle;

                return (
                  <div
                    key={step.id}
                    className={
                      `chat-trace-item is-${kind}` +
                      (step.status === "error" ? " is-error" : "") +
                      (isOpen ? " is-expanded" : "")
                    }
                  >
                    <button
                      type="button"
                      className="chat-trace-row"
                      disabled={!hasDetail}
                      aria-expanded={hasDetail ? isOpen : undefined}
                      onClick={toggle}
                    >
                      <span className="chat-trace-glyph">
                        <StepStatusIcon kind={kind} status={step.status} />
                      </span>
                      <span className={`chat-trace-badge is-${kind}`}>
                        {kind === "mcp" ? "MCP" : "Tool"}
                      </span>
                      <span className="chat-trace-title">{step.title}</span>
                      {toolChipText ? (
                        <code className={`chat-trace-chip is-${kind}`} title={toolChipText}>
                          {toolChipText}
                        </code>
                      ) : null}
                      <span className="chat-trace-duration">
                        {step.status === "running"
                          ? "执行中…"
                          : `for ${formatDuration(step.duration_ms)}`}
                      </span>
                      {hasDetail ? (
                        <span className="chat-trace-row-chevron" aria-hidden="true">
                          {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </span>
                      ) : null}
                    </button>
                    {step.summary ? <p className="chat-trace-result-line">{step.summary}</p> : null}
                    {isOpen && hasDetail ? (
                      <div className={`chat-trace-io is-${kind}`}>
                        {kind === "mcp" && mcpTarget ? (
                          <div className="chat-trace-io-meta">
                            <span>Server</span>
                            <code>{mcpTarget.server}</code>
                            <span>Method</span>
                            <code>{mcpTarget.tool}</code>
                          </div>
                        ) : null}
                        {parsed.args && Object.keys(parsed.args).length > 0 ? (
                          <div className="chat-trace-io-block">
                            <div className="chat-trace-io-head">
                              <span>{kind === "mcp" ? "MCP 请求参数" : "调用参数"}</span>
                              <CopySnippetButton text={JSON.stringify(parsed.args, null, 2)} />
                            </div>
                            <pre>{JSON.stringify(parsed.args, null, 2)}</pre>
                          </div>
                        ) : null}
                        {parsed.error ? (
                          <div className="chat-trace-io-block is-error">
                            <div className="chat-trace-io-head">
                              <span>错误信息</span>
                            </div>
                            <pre>{parsed.error}</pre>
                          </div>
                        ) : parsed.result !== undefined ? (
                          <div className="chat-trace-io-block">
                            <div className="chat-trace-io-head">
                              <span>{kind === "mcp" ? "MCP 返回结果" : "返回结果"}</span>
                              <CopySnippetButton
                                text={
                                  typeof parsed.result === "string"
                                    ? parsed.result
                                    : JSON.stringify(parsed.result, null, 2)
                                }
                              />
                            </div>
                            <pre>
                              {typeof parsed.result === "string"
                                ? parsed.result
                                : JSON.stringify(parsed.result, null, 2)}
                            </pre>
                          </div>
                        ) : parsed.raw ? (
                          <div className="chat-trace-io-block">
                            <div className="chat-trace-io-head">
                              <span>执行详情</span>
                              <CopySnippetButton text={parsed.raw} />
                            </div>
                            <pre>{parsed.raw}</pre>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {subAgentSteps.length > 0 ? (
        <ChatSubAgentCardList steps={subAgentSteps} onInspect={onInspectSubAgent} />
      ) : null}
    </>
  );
}
