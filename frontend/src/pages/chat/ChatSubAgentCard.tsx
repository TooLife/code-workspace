import { AlertCircle, Bot, CheckCircle2, ChevronRight, Layers, Loader2 } from "lucide-react";
import type { ChatStep } from "../../api/chat.ts";

export type SubAgentInspectTarget =
  | {
      kind: "skill";
      title: string;
      engine: string;
      target?: string;
      status: ChatStep["status"];
      durationMs: number;
      runId?: string;
      subAgentId: string;
      summary?: string;
      artifactPreview?: string;
    }
  | {
      kind: "cli_worker";
      title: string;
      engine: string;
      role: string;
      repositoryAlias?: string;
      batchId: string;
      dispatchId: string;
      workspaceId: string;
    };

function formatDuration(ms: number): string {
  if (!ms || ms < 100) return "<0.1s";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = ms / 1000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

/**
 * 主对话内渲染的 Cursor 风格 Sub-Agent 子层级产物卡片：
 * - 独立于主 Agent 的普通思考/工具折叠条，不在主消息内平铺子 Agent 的几十次内部调用；
 * - 点击任意条目滑出右侧独立 `SubAgentInspectorDrawer` 查看具体执行过程与产物报告。
 */
export function ChatSubAgentCardList({
  steps,
  onInspect,
}: {
  steps: ChatStep[];
  onInspect?: (target: SubAgentInspectTarget) => void;
}) {
  if (!steps.length) return null;

  return (
    <div className="chat-subagent-group" role="region" aria-label="Sub-Agent 子任务执行产物">
      <div className="chat-subagent-group-head">
        <Layers size={12} aria-hidden="true" />
        <span>Sub-Agent 子层级执行（{steps.length}）</span>
      </div>
      <div className="chat-subagent-list">
        {steps.map((step) => {
          const meta = step.sub_agent;
          const engine = meta?.engine || step.tool_name || step.subtitle || "sub-agent";
          const toolCalls = meta?.stats?.tool_calls ?? 0;
          const subWorkers = meta?.stats?.sub_workers ?? 0;
          const inspectTarget: SubAgentInspectTarget =
            meta?.source === "cli_worker" && meta.batch_id && meta.dispatch_id
              ? {
                  kind: "cli_worker",
                  title: step.title,
                  engine,
                  role: step.subtitle || engine,
                  repositoryAlias: meta.target,
                  batchId: meta.batch_id,
                  dispatchId: meta.dispatch_id,
                  workspaceId: "",
                }
              : {
                  kind: "skill",
                  title: step.title,
                  engine,
                  target: meta?.target,
                  status: step.status,
                  durationMs: step.duration_ms || 0,
                  runId: meta?.run_id,
                  subAgentId: meta?.sub_agent_id || step.id,
                  summary: step.summary,
                  artifactPreview: meta?.artifact_preview,
                };

          const metaBits = [
            step.status === "running" ? "运行中" : step.status === "error" ? "执行失败" : "已完成",
            toolCalls > 0 ? `${toolCalls} 次工具` : "",
            subWorkers > 0 ? `${subWorkers} 个子仓` : "",
            step.status !== "running" && step.duration_ms > 0
              ? formatDuration(step.duration_ms)
              : "",
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <button
              key={step.id}
              type="button"
              className={`chat-subagent-card is-${step.status}`}
              onClick={() => onInspect?.(inspectTarget)}
              aria-label={`查看 Sub-Agent 执行详情：${step.title}`}
            >
              <span className="chat-subagent-status-icon" aria-hidden="true">
                {step.status === "running" ? (
                  <Loader2 size={14} className="chat-step-spin" />
                ) : step.status === "error" ? (
                  <AlertCircle size={14} />
                ) : (
                  <CheckCircle2 size={14} />
                )}
              </span>
              <span className="chat-subagent-body">
                <span className="chat-subagent-top">
                  <strong className="chat-subagent-title">{step.title}</strong>
                  <span className="chat-subagent-engine">
                    <Bot size={11} aria-hidden="true" />
                    <span>{engine}</span>
                  </span>
                  {meta?.target ? (
                    <code className="chat-subagent-target">{meta.target}</code>
                  ) : null}
                </span>
                <span className="chat-subagent-meta">{metaBits}</span>
                {step.status === "running" && step.summary ? (
                  <span className="chat-subagent-excerpt">{step.summary}</span>
                ) : meta?.artifact_preview ? (
                  <span className="chat-subagent-excerpt">{meta.artifact_preview}</span>
                ) : step.status === "error" && step.summary ? (
                  <span className="chat-subagent-excerpt is-error">{step.summary}</span>
                ) : null}
              </span>
              <span className="chat-subagent-cta" aria-hidden="true">
                <span>详情</span>
                <ChevronRight size={13} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
