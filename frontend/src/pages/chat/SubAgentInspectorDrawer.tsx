import {
  Activity,
  AlertCircle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  FileText,
  HelpCircle,
  Layers,
  Loader2,
  Send,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  useAnswerWorkerDecision,
  useOrchestrationBatch,
  workerAgentDisplayName,
  workerTransportLabel,
} from "../../api/workspace-artifacts.ts";
import { streamAgentXRayRun, useAgentXRayRun, type AgentXRayEvent } from "../../api/xray.ts";
import { ChatMarkdown } from "./ChatMarkdown.tsx";
import type { SubAgentInspectTarget } from "./ChatSubAgentCard.tsx";

type DrawerTab = "steps" | "artifacts";

function formatMs(ms?: number): string {
  if (!ms || ms < 100) return "<0.1s";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const s = ms / 1000;
  return s >= 10 ? `${Math.round(s)}s` : `${s.toFixed(1)}s`;
}

function SkillSubAgentBody({
  target,
  tab,
}: {
  target: Extract<SubAgentInspectTarget, { kind: "skill" }>;
  tab: DrawerTab;
}) {
  const runId = target.runId || "";
  const isLive = target.status === "running" && Boolean(runId);
  const runQuery = useAgentXRayRun(runId, { enabled: Boolean(runId) && !isLive, full: true });
  const [liveEvents, setLiveEvents] = useState<AgentXRayEvent[]>([]);

  useEffect(() => {
    if (!isLive || !runId) {
      setLiveEvents([]);
      return;
    }
    const controller = new AbortController();
    setLiveEvents([]);
    void streamAgentXRayRun(
      runId,
      {
        onEvent: (ev) => {
          setLiveEvents((prev) =>
            prev.some((item) => item.seq === ev.seq) ? prev : [...prev, ev],
          );
        },
      },
      controller.signal,
    ).catch(() => undefined);
    return () => controller.abort();
  }, [isLive, runId]);

  const events = isLive ? liveEvents : (runQuery.data?.events ?? []);

  const subEvents = useMemo(() => {
    return events.filter((ev) => {
      const isSubActor = ev.agentId !== "main" && ev.agentId !== "system";
      const isInteresting =
        ev.kind === "tool_execution" ||
        ev.kind === "agent_start" ||
        ev.kind === "guardrail_event" ||
        ev.kind === "context_assembled" ||
        ev.kind === "run_end";
      if (isSubActor && isInteresting) return true;
      if (ev.kind === "tool_execution" && ev.data?.name === "run_skill") return true;
      return false;
    });
  }, [events]);

  const artifactMarkdown = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev.kind === "tool_execution" && ev.data?.name === "run_skill") {
        const raw = ev.data?.rawResult as { markdown?: unknown } | undefined;
        if (typeof raw?.markdown === "string" && raw.markdown.trim()) {
          return raw.markdown;
        }
      }
      if (ev.kind === "llm_response" && ev.agentId !== "main") {
        const content = typeof ev.data?.content === "string" ? ev.data.content.trim() : "";
        if (content) return content;
      }
    }
    return target.artifactPreview || "";
  }, [events, target.artifactPreview]);

  if (!runId) {
    return (
      <div className="subagent-drawer-empty">
        <p>{target.summary || "该 Sub-Agent 未关联本机详细执行轨迹。"}</p>
      </div>
    );
  }

  if (!isLive && runQuery.isLoading) {
    return (
      <div className="subagent-drawer-loading">
        <Loader2 size={15} className="chat-step-spin" />
        <span>正在加载 Sub-Agent 执行轨迹…</span>
      </div>
    );
  }

  if (tab === "artifacts") {
    return (
      <div className="subagent-drawer-artifacts">
        {artifactMarkdown ? (
          <div className="subagent-artifact-card">
            <div className="subagent-artifact-head">
              <FileText size={13} />
              <strong>Sub-Agent 输出报告</strong>
            </div>
            <div className="subagent-artifact-body">
              <ChatMarkdown content={artifactMarkdown} />
            </div>
          </div>
        ) : (
          <p className="subagent-drawer-empty">
            {isLive ? "Sub-Agent 正在执行，完成后将在此呈现完整产出…" : "暂无独立报告产物。"}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="subagent-drawer-timeline">
      {subEvents.length === 0 ? (
        <p className="subagent-drawer-empty">
          {isLive ? "等待 Sub-Agent 上报执行步骤…" : "暂无可展示的子步骤记录。"}
        </p>
      ) : (
        <ol className="subagent-step-list">
          {subEvents.map((ev) => {
            const toolName = typeof ev.data?.name === "string" ? ev.data.name : "";
            const summary = typeof ev.data?.summary === "string" ? ev.data.summary : "";
            const err = typeof ev.data?.error === "string" ? ev.data.error : "";
            const args =
              ev.data?.args && typeof ev.data.args === "object" ? JSON.stringify(ev.data.args) : "";
            return (
              <li
                key={ev.seq}
                className={`subagent-step-item is-${ev.kind}${err ? " is-error" : ""}`}
              >
                <div className="subagent-step-row">
                  <span className="subagent-step-actor">{ev.agentId}</span>
                  <strong className="subagent-step-title">{ev.title}</strong>
                  {ev.durationMs ? (
                    <span className="subagent-step-dur">{formatMs(ev.durationMs)}</span>
                  ) : null}
                </div>
                {toolName && args ? (
                  <code className="subagent-step-args">
                    {toolName}({args.length > 160 ? `${args.slice(0, 159)}…` : args})
                  </code>
                ) : null}
                {err ? (
                  <p className="subagent-step-summary is-error">{err}</p>
                ) : summary ? (
                  <p className="subagent-step-summary">{summary}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function CliWorkerSubAgentBody({
  target,
  tab,
}: {
  target: Extract<SubAgentInspectTarget, { kind: "cli_worker" }>;
  tab: DrawerTab;
}) {
  const batchQuery = useOrchestrationBatch(target.batchId, Boolean(target.batchId));
  const answerDecision = useAnswerWorkerDecision();
  const [answerMap, setAnswerMap] = useState<Record<string, string>>({});

  const batch = batchQuery.data?.batch;
  const worker = batch?.workers.find((w) => w.dispatchId === target.dispatchId);

  if (batchQuery.isLoading) {
    return (
      <div className="subagent-drawer-loading">
        <Loader2 size={15} className="chat-step-spin" />
        <span>正在同步 Worker 实时执行状态…</span>
      </div>
    );
  }

  if (!batch || !worker) {
    return (
      <div className="subagent-drawer-empty">
        <p>未找到该 Worker 的实时编排状态（可能已被清理）。</p>
      </div>
    );
  }

  const pendingDecisions = batch.decisions.filter(
    (d) => d.status === "pending" && d.dispatchId === worker.dispatchId,
  );
  const planEntries = worker.livePlanEntries ?? [];
  const wsId = target.workspaceId || batch.workspaceId;

  async function submitDecision(decisionId: string, answer: string) {
    if (!answer.trim()) return;
    await answerDecision.mutateAsync({
      decisionId,
      answer: answer.trim(),
      workspaceId: wsId,
      batchId: batch!.batchId,
    });
    setAnswerMap((prev) => ({ ...prev, [decisionId]: "" }));
  }

  if (tab === "artifacts") {
    const summary = worker.workerSummary;
    const plans = worker.reportedPlans ?? [];
    return (
      <div className="subagent-drawer-artifacts">
        {summary ? (
          <div className="subagent-artifact-card">
            <div className="subagent-artifact-head">
              <FileText size={13} />
              <strong>Worker 执行摘要</strong>
            </div>
            <div className="subagent-artifact-body">
              <ChatMarkdown content={summary.summary || "已完成任务"} />
              {summary.verificationCommand ? (
                <p className="subagent-verify-note">
                  验证命令：<code>{summary.verificationCommand}</code>
                  {summary.verificationPassed !== undefined
                    ? summary.verificationPassed
                      ? "（已通过）"
                      : "（未通过）"
                    : ""}
                </p>
              ) : null}
              {summary.risks?.length ? (
                <div className="subagent-file-list">
                  <span>注意事项（{summary.risks.length}）</span>
                  <ul>
                    {summary.risks.map((risk, idx) => (
                      <li key={idx}>{risk}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {plans.map((p) => (
          <div key={p.id} className="subagent-artifact-card">
            <div className="subagent-artifact-head">
              <Layers size={13} />
              <strong>{p.title || p.relPath}</strong>
            </div>
            <div className="subagent-artifact-body">
              <p>
                Plan 文件：<code>{p.relPath}</code>
              </p>
              {p.targetFiles?.length ? (
                <div className="subagent-file-list">
                  <span>目标文件（{p.targetFiles.length}）</span>
                  <ul>
                    {p.targetFiles.map((file) => (
                      <li key={file}>
                        <code>{file}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </div>
        ))}

        {!summary && plans.length === 0 ? (
          <p className="subagent-drawer-empty">
            {worker.status === "running"
              ? "Worker 正在执行中，产出 Plan / 摘要后将实时呈现…"
              : "该 Worker 尚未上报独立文档或 Plan 产物。"}
          </p>
        ) : null}

        {wsId ? (
          <Link className="button-link" to={`/workspaces/${wsId}?tab=changes`}>
            <span>前往 Workspace Changes 查看完整 Git Diff</span>
            <ArrowRight size={12} />
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <div className="subagent-drawer-timeline">
      {pendingDecisions.length > 0 ? (
        <div className="subagent-decisions">
          {pendingDecisions.map((d) => (
            <div key={d.decisionId} className="wo-decision-card is-compact">
              <div className="wo-decision-head">
                <HelpCircle size={13} />
                <strong>等待拍板：{d.question}</strong>
              </div>
              {d.options?.length ? (
                <div className="wo-decision-options">
                  {d.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className={opt === d.recommendedOption ? "primary" : undefined}
                      disabled={answerDecision.isPending}
                      onClick={() => void submitDecision(d.decisionId, opt)}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="wo-decision-input-row">
                <input
                  value={answerMap[d.decisionId] || ""}
                  placeholder="输入答复唤醒 Worker…"
                  onChange={(e) =>
                    setAnswerMap((prev) => ({ ...prev, [d.decisionId]: e.target.value }))
                  }
                />
                <button
                  type="button"
                  className="primary"
                  disabled={answerDecision.isPending || !(answerMap[d.decisionId] || "").trim()}
                  onClick={() => void submitDecision(d.decisionId, answerMap[d.decisionId] || "")}
                >
                  <Send size={11} /> 回复
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="subagent-worker-overview">
        <span className={`wo-status-badge is-${worker.status}`}>{worker.status}</span>
        <span className="wa-tag">
          {workerAgentDisplayName(worker.agentId, worker.tool)}
          {worker.transport ? ` · ${workerTransportLabel(worker.transport)}` : ""}
        </span>
        {worker.repositoryAlias ? <code>{worker.repositoryAlias}</code> : null}
        <span className="wa-tag">权限：{worker.permissionMode}</span>
      </div>

      <div className="subagent-prompt-box">
        <div className="subagent-artifact-head">
          <Wrench size={12} />
          <strong>派发指令</strong>
        </div>
        <p>{worker.prompt}</p>
      </div>

      {planEntries.length > 0 ? (
        <div className="subagent-plan-box">
          <div className="subagent-artifact-head">
            <Layers size={12} />
            <strong>
              实时 Plan（{planEntries.filter((e) => e.status === "completed").length}/
              {planEntries.length}）
            </strong>
          </div>
          <ol className="subagent-plan-list">
            {planEntries.map((entry, idx) => (
              <li key={idx} className={`is-${entry.status}`}>
                {entry.status === "completed" ? (
                  <CheckCircle2 size={12} />
                ) : entry.status === "in_progress" ? (
                  <Loader2 size={12} className="chat-step-spin" />
                ) : (
                  <Clock size={12} />
                )}
                <span>{entry.content}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {worker.error ? (
        <p className="chat-card-error" role="alert">
          <AlertCircle size={13} /> {worker.error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Cursor 风格的右侧独立 Sub-Agent 详情抽屉：
 * - 点击主对话中的任意 Sub-Agent 产物卡片或外部 Worker 条目打开；
 * - 提供「执行过程」与「产物」两栏视图，避免把子 Agent 几十步细节塞进主对话流。
 */
export function SubAgentInspectorDrawer({
  target,
  onClose,
  onOpenXRay,
}: {
  target: SubAgentInspectTarget | null;
  onClose: () => void;
  onOpenXRay?: (runId: string) => void;
}) {
  const [tab, setTab] = useState<DrawerTab>("steps");

  useEffect(() => {
    setTab("steps");
  }, [target?.kind, target?.kind === "skill" ? target.subAgentId : target?.dispatchId]);

  if (!target) return null;

  const subtitle =
    target.kind === "cli_worker"
      ? [target.role, target.engine, target.repositoryAlias].filter(Boolean).join(" · ")
      : [target.engine, target.target].filter(Boolean).join(" · ");

  return (
    <aside
      className="subagent-drawer"
      role="complementary"
      aria-label={`Sub-Agent 执行详情：${target.title}`}
    >
      <header className="subagent-drawer-head">
        <div className="subagent-drawer-title-wrap">
          <div className="subagent-drawer-title-row">
            <Bot size={15} />
            <strong>{target.title}</strong>
          </div>
          {subtitle ? <span className="subagent-drawer-sub">{subtitle}</span> : null}
        </div>
        <div className="subagent-drawer-actions">
          {target.kind === "skill" && target.runId && onOpenXRay ? (
            <button
              type="button"
              className="chat-icon-btn"
              title="在 X-Ray 透视台查看原始报文"
              aria-label="在 X-Ray 透视台查看原始报文"
              onClick={() => onOpenXRay(target.runId!)}
            >
              <Activity size={14} />
            </button>
          ) : null}
          <button
            type="button"
            className="chat-icon-btn"
            aria-label="关闭 Sub-Agent 详情"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
      </header>

      <div className="subagent-drawer-tabs" role="tablist" aria-label="Sub-Agent 详情视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "steps"}
          className={tab === "steps" ? "is-active" : undefined}
          onClick={() => setTab("steps")}
        >
          执行过程
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "artifacts"}
          className={tab === "artifacts" ? "is-active" : undefined}
          onClick={() => setTab("artifacts")}
        >
          产物与报告
        </button>
      </div>

      <div className="subagent-drawer-content">
        {target.kind === "skill" ? (
          <SkillSubAgentBody target={target} tab={tab} />
        ) : (
          <CliWorkerSubAgentBody target={target} tab={tab} />
        )}
      </div>
    </aside>
  );
}
