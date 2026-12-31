import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  GitBranch,
  HelpCircle,
  Loader2,
  Lock,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ApiClientError } from "../../api/client.ts";
import {
  MANAGED_CLI_TOOL_OPTIONS,
  sessionStatusLabel,
  sessionToolLabel,
  useOpenAgentSession,
  type AgentSession,
  type ManagedCliTool,
} from "../../api/local.ts";
import {
  isOrchestrationBatchActive,
  streamOrchestrationBatch,
  useAnswerWorkerDecision,
  useCancelOrchestration,
  useResumeOrchestrationWorker,
  useTriggerWorkerReview,
  useWorkspaceOrchestrations,
  workerAgentDisplayName,
  workerTransportLabel,
  type PublicOrchestrationBatch,
  type PublicWorkerDispatch,
  type WorkerDecisionRequest,
  type WorkerDispatchStatus,
} from "../../api/workspace-artifacts.ts";
import { BringToChatAction } from "../../components/BringToChatAction.tsx";
import { ManagedCliThreadView } from "../../components/ManagedCliThreadView.tsx";
import { buildChatHandoffState } from "../../lib/agent-handoff.ts";
import { ChatMarkdown, CopyMessageButton } from "../chat/ChatMarkdown.tsx";
import { AgentEngineBadge, WorkspaceNonCodeArtifactsPanel } from "./WorkspaceArtifactsPanel.tsx";
import { WorkspaceCliDispatchPanel } from "./WorkspaceCliDispatchPanel.tsx";

const WORKER_STATUS_LABEL: Record<WorkerDispatchStatus, string> = {
  queued: "排队待启动",
  waiting_lock: "等同仓写锁",
  running: "运行中",
  waiting_decision: "待拍板",
  reviewing: "验收中",
  retrying: "打回重试",
  succeeded: "已完成",
  failed: "执行失败",
  cancelled: "已中止",
};

const BATCH_STATUS_LABEL: Record<PublicOrchestrationBatch["status"], string> = {
  planned: "待启动",
  running: "编排运行中",
  waiting_decision: "等待拍板",
  reviewing: "验收中",
  completed: "全部完成",
  partial_failed: "部分异常",
  cancelled: "已中止",
};

const BATCH_COUNT_ORDER: ReadonlyArray<{
  status: WorkerDispatchStatus;
  label: string;
}> = [
  { status: "running", label: "运行中" },
  { status: "waiting_decision", label: "待拍板" },
  { status: "waiting_lock", label: "等同仓锁" },
  { status: "reviewing", label: "验收中" },
  { status: "retrying", label: "重试中" },
  { status: "queued", label: "排队" },
  { status: "succeeded", label: "已完成" },
  { status: "failed", label: "失败" },
  { status: "cancelled", label: "已中止" },
];

function summarizeBatchWorkers(
  workers: PublicWorkerDispatch[],
): Array<{ status: WorkerDispatchStatus; label: string; count: number }> {
  const counts = new Map<WorkerDispatchStatus, number>();
  for (const w of workers) {
    counts.set(w.status, (counts.get(w.status) ?? 0) + 1);
  }
  return BATCH_COUNT_ORDER.flatMap((item) => {
    const count = counts.get(item.status) ?? 0;
    return count > 0 ? [{ ...item, count }] : [];
  });
}

function cliToolLabel(tool: ManagedCliTool): string {
  return MANAGED_CLI_TOOL_OPTIONS.find((item) => item.id === tool)?.label || tool;
}

function formatStamp(value?: string): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function stripMarkdownPreview(markdown: string, maxLen = 180): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " [代码片段] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#+\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1)}…` : plain;
}

function DecisionGateCard({
  decision,
  workspaceId,
}: {
  decision: WorkerDecisionRequest;
  workspaceId: string;
}) {
  const answerMutation = useAnswerWorkerDecision();
  const [customAnswer, setCustomAnswer] = useState("");

  async function submit(answerText: string) {
    if (!answerText.trim()) return;
    await answerMutation.mutateAsync({
      decisionId: decision.decisionId,
      answer: answerText.trim(),
      workspaceId,
      batchId: decision.batchId,
    });
    setCustomAnswer("");
  }

  return (
    <div
      className="wo-decision-card"
      role="region"
      aria-label={`待拍板决策：${decision.workerTitle}`}
    >
      <div className="wo-decision-head">
        <HelpCircle size={15} />
        <strong>
          [{decision.workerRole}] {decision.workerTitle} 请求拍板
        </strong>
        <span className="wa-tag">{cliToolLabel(decision.tool)}</span>
      </div>
      <p className="wo-decision-question">{decision.question}</p>
      {decision.context ? <p className="wo-decision-context">{decision.context}</p> : null}
      {decision.options && decision.options.length > 0 ? (
        <div className="wo-decision-options">
          {decision.options.map((opt) => (
            <button
              key={opt}
              type="button"
              className={opt === decision.recommendedOption ? "primary" : undefined}
              disabled={answerMutation.isPending}
              onClick={() => void submit(opt)}
            >
              {opt}
              {opt === decision.recommendedOption ? "（推荐）" : ""}
            </button>
          ))}
        </div>
      ) : null}
      <div className="wo-decision-input-row">
        <input
          aria-label={`回复 ${decision.workerRole} 的决策问题`}
          value={customAnswer}
          placeholder="或直接输入你的明确拍板意见，提交后子 Agent 原地继续执行…"
          disabled={answerMutation.isPending}
          onChange={(e) => setCustomAnswer(e.target.value)}
        />
        <button
          type="button"
          className="primary"
          disabled={answerMutation.isPending || !customAnswer.trim()}
          onClick={() => void submit(customAnswer)}
        >
          <Send size={12} />
          <span>{answerMutation.isPending ? "提交中…" : "回复并继续"}</span>
        </button>
      </div>
      {answerMutation.error instanceof ApiClientError ? (
        <p className="chat-card-error" role="alert">
          {answerMutation.error.message}
        </p>
      ) : null}
    </div>
  );
}

function WorkerSummaryBox({ summary }: { summary: string }) {
  const [expanded, setExpanded] = useState(false);
  const [isTruncated, setIsTruncated] = useState(false);
  const previewRef = useRef<HTMLParagraphElement | null>(null);

  const plainPreview = useMemo(() => stripMarkdownPreview(summary, 1200), [summary]);
  const hasRichContent = useMemo(() => /\n|```|^#+\s/m.test(summary.trim()), [summary]);

  useLayoutEffect(() => {
    if (expanded) return;
    const el = previewRef.current;
    if (!el) return;

    const measure = () => {
      setIsTruncated(el.scrollHeight > el.clientHeight + 1);
    };
    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, plainPreview]);

  const canToggle = expanded || isTruncated || hasRichContent;

  return (
    <div className="wo-worker-summary-box">
      <div className="wo-worker-summary-head">
        <span>执行摘要</span>
        <div className="wo-worker-summary-tools">
          <CopyMessageButton content={summary} />
          {canToggle ? (
            <button
              type="button"
              className="wo-summary-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起" : "展开全文"}
            </button>
          ) : null}
        </div>
      </div>
      {expanded ? (
        <div className="wo-worker-summary is-expanded">
          <ChatMarkdown content={summary} />
        </div>
      ) : (
        <p ref={previewRef} className="wo-worker-summary-preview">
          {plainPreview}
        </p>
      )}
    </div>
  );
}

function WorkerCard({
  batch,
  worker,
  workspaceId,
  onSelectPlan,
}: {
  batch: PublicOrchestrationBatch;
  worker: PublicWorkerDispatch;
  workspaceId: string;
  onSelectPlan?: (planRef: string) => void;
}) {
  const [showThread, setShowThread] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeText, setResumeText] = useState("");
  const resumeWorker = useResumeOrchestrationWorker();
  const reviewWorker = useTriggerWorkerReview();
  const cancelWorker = useCancelOrchestration();

  const rootRunId = worker.cliRunIds[0] || "";
  const isActive =
    worker.status === "queued" ||
    worker.status === "waiting_lock" ||
    worker.status === "running" ||
    worker.status === "waiting_decision" ||
    worker.status === "reviewing" ||
    worker.status === "retrying";
  const hasActions =
    Boolean(rootRunId) || (!isActive && Boolean(worker.workerSessionId)) || isActive;

  async function handleResume() {
    if (!resumeText.trim()) return;
    await resumeWorker.mutateAsync({
      batchId: batch.batchId,
      dispatchId: worker.dispatchId,
      workspaceId,
      prompt: resumeText.trim(),
    });
    setResumeText("");
    setResumeOpen(false);
    setShowThread(true);
  }

  return (
    <div className={`wo-worker-card is-${worker.status}`}>
      <div className="wo-worker-head">
        <strong className="wo-worker-title" title={worker.title}>
          {worker.title}
        </strong>
        <span className={`wo-status-badge is-${worker.status}`}>
          {worker.status === "running" ||
          worker.status === "reviewing" ||
          worker.status === "retrying" ? (
            <Loader2 size={11} className="chat-step-spin" />
          ) : worker.status === "waiting_lock" ? (
            <Lock size={11} />
          ) : worker.status === "succeeded" ? (
            <CheckCircle2 size={11} />
          ) : worker.status === "failed" ? (
            <AlertCircle size={11} />
          ) : (
            <Clock size={11} />
          )}
          <span>{WORKER_STATUS_LABEL[worker.status]}</span>
        </span>
      </div>

      <div className="wo-worker-meta">
        <AgentEngineBadge
          tool={worker.agentId || worker.tool}
          fallbackLabel={
            worker.agentId
              ? workerAgentDisplayName(worker.agentId, cliToolLabel(worker.tool))
              : cliToolLabel(worker.tool)
          }
        />
        <span className="wo-meta-role">{worker.role}</span>
        {worker.repositoryAlias ? (
          <span className="wa-repo-chip" title={worker.repositoryAlias}>
            <GitBranch size={11} />
            <span>{worker.repositoryAlias}</span>
          </span>
        ) : null}
        {worker.transport ? (
          <span className="wa-tag">{workerTransportLabel(worker.transport)}</span>
        ) : null}
        <code className="wo-meta-code">{worker.permissionMode}</code>
        {worker.taskKey ? (
          <code className="wo-task-key" title={worker.taskKey}>
            {worker.taskKey}
          </code>
        ) : null}
        {worker.attempt > 1 ? <span className="wa-tag">第 {worker.attempt} 轮</span> : null}
      </div>

      {worker.lockReason ? (
        <p className="wo-worker-hint">
          <Lock size={12} /> {worker.lockReason}
        </p>
      ) : null}
      {worker.error ? (
        <p className="chat-card-error" role="alert">
          {worker.error}
        </p>
      ) : null}

      {worker.workerSummary?.summary ? (
        <WorkerSummaryBox summary={worker.workerSummary.summary} />
      ) : null}

      {worker.livePlanEntries && worker.livePlanEntries.length > 0 ? (
        <ul className="wo-live-plan-list" aria-label="子 Agent 实时执行计划">
          {worker.livePlanEntries.map((entry, idx) => (
            <li key={idx} className={`wo-live-plan-item is-${entry.status}`}>
              <span className="wo-live-plan-dot" aria-hidden="true" />
              <span>{entry.content}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {worker.reportedPlans.length > 0 ? (
        <div className="wo-worker-plans">
          {worker.reportedPlans.map((plan) => (
            <button
              key={plan.id}
              type="button"
              className="wa-tag is-adopted"
              onClick={() => onSelectPlan?.(plan.relPath)}
            >
              <Sparkles size={11} /> 方案：{plan.title}
            </button>
          ))}
        </div>
      ) : null}

      {worker.reviewHistory.length > 0 ? (
        <div className="wo-review-list">
          {worker.reviewHistory.map((rev) => (
            <div key={rev.attempt} className={`wo-review-row is-${rev.verdict}`}>
              <ShieldCheck size={12} />
              <span>
                第 {rev.attempt} 轮验收：
                <strong>{rev.verdict === "approved" ? "通过" : "要求修补"}</strong> — {rev.feedback}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {hasActions ? (
        <div className="wo-worker-actions">
          {rootRunId ? (
            <button type="button" onClick={() => setShowThread((v) => !v)}>
              {showThread ? "收起执行日志" : "查看实时日志与 Diff"}
            </button>
          ) : null}
          {!isActive && (rootRunId || worker.workerSessionId) ? (
            <>
              <button
                type="button"
                disabled={reviewWorker.isPending}
                onClick={() =>
                  reviewWorker.mutate({
                    batchId: batch.batchId,
                    dispatchId: worker.dispatchId,
                    workspaceId,
                  })
                }
              >
                <ShieldCheck size={12} />
                <span>{reviewWorker.isPending ? "验收中…" : "主 Agent 验收"}</span>
              </button>
              <button type="button" onClick={() => setResumeOpen((v) => !v)}>
                {resumeOpen ? "取消续跑" : "追问 / 打回重跑"}
              </button>
            </>
          ) : null}
          {isActive ? (
            <button
              type="button"
              className="wo-action-stop"
              disabled={cancelWorker.isPending}
              onClick={() =>
                cancelWorker.mutate({
                  batchId: batch.batchId,
                  dispatchId: worker.dispatchId,
                  workspaceId,
                })
              }
            >
              <Square size={10} />
              <span>中止</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {resumeOpen ? (
        <div className="wo-resume-box">
          <input
            aria-label={`向 ${worker.title} 发送追问或打回指令`}
            value={resumeText}
            placeholder="输入修补要求或补充指令，提交后将自动 --resume 续跑…"
            onChange={(e) => setResumeText(e.target.value)}
          />
          <button
            type="button"
            className="primary"
            disabled={resumeWorker.isPending || !resumeText.trim()}
            onClick={() => void handleResume()}
          >
            {resumeWorker.isPending ? "启动中…" : "发送并续跑"}
          </button>
        </div>
      ) : null}

      {showThread && rootRunId ? (
        <div className="wo-embedded-thread">
          <ManagedCliThreadView workspaceId={workspaceId} rootRunId={rootRunId} compact />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Agent-First 动态流面板：
 * - 彻底移除重型手填多仓编排 Admin 表单，回归「带入对话由主 Agent 自动拆解派发」；
 * - 唯一承载待拍板 Decision Gate、编排批次状态流、本机外部 Agent 会话，以及按需展开的轻量 CLI 终端兜底。
 */
export function WorkspaceOrchestrationPanel({
  workspaceId,
  workspaceSlug,
  mountedHere,
  sessions,
  sessionsLoading,
  sessionsError,
}: {
  workspaceId: string;
  workspaceSlug?: string;
  mountedHere: boolean;
  sessions: AgentSession[];
  sessionsLoading: boolean;
  sessionsError: boolean;
}) {
  const queryClient = useQueryClient();
  const orchestrationsQuery = useWorkspaceOrchestrations(workspaceId, mountedHere);
  const cancelBatch = useCancelOrchestration();
  const openSession = useOpenAgentSession();
  const [singleCliOpen, setSingleCliOpen] = useState(false);
  const [selectedPlanRef, setSelectedPlanRef] = useState("");

  const batches = orchestrationsQuery.data?.items ?? [];
  const activeBatch = batches.find((b) => isOrchestrationBatchActive(b));

  useEffect(() => {
    if (!activeBatch) return;
    const controller = new AbortController();
    void streamOrchestrationBatch(
      activeBatch.batchId,
      {
        onBatchUpdated: () => {
          void queryClient.invalidateQueries({
            queryKey: ["workspace-orchestrations", workspaceId],
          });
          void queryClient.invalidateQueries({ queryKey: ["workspace-artifacts", workspaceId] });
        },
        onDone: () => {
          void queryClient.invalidateQueries({
            queryKey: ["workspace-orchestrations", workspaceId],
          });
          void queryClient.invalidateQueries({ queryKey: ["workspace-artifacts", workspaceId] });
        },
      },
      controller.signal,
    ).catch(() => undefined);
    return () => controller.abort();
  }, [activeBatch?.batchId, queryClient, workspaceId]);

  const pendingDecisions = useMemo(
    () => batches.flatMap((b) => b.decisions.filter((d) => d.status === "pending")),
    [batches],
  );

  if (!mountedHere) {
    return (
      <section className="wa-empty-hero" aria-label="Agent 动态">
        <Sparkles size={20} />
        <div>
          <strong>尚未挂载到当前电脑</strong>
          <p>挂载本机副本后可查看主/子 Agent 编排动态与本机 Coding Agent 会话。</p>
        </div>
      </section>
    );
  }

  return (
    <section className="wo-panel" aria-label="Agent 编排与本机会话">
      {pendingDecisions.length > 0 ? (
        <div className="wo-decisions-banner" aria-label="待拍板决策门">
          <div className="wo-decisions-banner-head">
            <strong>待你拍板（Decision Gate · {pendingDecisions.length}）</strong>
            <small>子 Agent 正在等待你的明确答复，提交后原地继续执行</small>
          </div>
          {pendingDecisions.map((decision) => (
            <DecisionGateCard
              key={decision.decisionId}
              decision={decision}
              workspaceId={workspaceId}
            />
          ))}
        </div>
      ) : null}

      <div className="wo-toolbar">
        <div className="wo-toolbar-title">
          <strong>Agent 协作动态</strong>
          <small>
            {batches.length > 0 || sessions.length > 0
              ? `${batches.length} 个编排批次 · ${sessions.length} 条本机会话`
              : "在底部对话框直接下达目标，主 Agent 会自动拆解并行派发并在此汇聚进展"}
          </small>
        </div>
        <div className="wo-toolbar-actions">
          {workspaceSlug ? (
            <BringToChatAction
              className="primary"
              handoff={buildChatHandoffState({
                prefillMentions: [{ type: "workspace", id: workspaceId, label: workspaceSlug }],
              })}
            >
              <Sparkles size={13} />
              <span>带入对话派发</span>
            </BringToChatAction>
          ) : null}
          <button type="button" onClick={() => setSingleCliOpen((v) => !v)}>
            <Terminal size={13} />
            <span>{singleCliOpen ? "收起 CLI 派发" : "派发给 CLI Agent"}</span>
          </button>
          <button
            type="button"
            className="wa-icon-refresh"
            aria-label="刷新 Agent 动态"
            title="刷新"
            disabled={orchestrationsQuery.isFetching}
            onClick={() => void orchestrationsQuery.refetch()}
          >
            <RefreshCw
              size={13}
              className={orchestrationsQuery.isFetching ? "chat-step-spin" : undefined}
            />
          </button>
        </div>
      </div>

      <WorkspaceCliDispatchPanel workspaceId={workspaceId} open={singleCliOpen} />

      {batches.length > 0 ? (
        <div className="wo-batch-list" aria-label="主/子 Agent 编排批次列表">
          {batches.map((batch) => {
            const statusCounts = summarizeBatchWorkers(batch.workers);
            return (
              <article key={batch.batchId} className="wo-batch-card">
                <header className="wo-batch-head">
                  <div className="wo-batch-info">
                    <div className="wo-batch-title-row">
                      <strong>{batch.title}</strong>
                      <span className={`wo-status-badge is-${batch.status}`}>
                        {BATCH_STATUS_LABEL[batch.status]}
                      </span>
                      {batch.autoReviewPolicy.enabled ? (
                        <span className="wa-tag">
                          自动验收 ≤ {batch.autoReviewPolicy.maxRetriesPerWorker} 轮
                        </span>
                      ) : null}
                    </div>
                    {batch.goal ? <p className="wo-batch-goal">{batch.goal}</p> : null}
                    {statusCounts.length > 0 ? (
                      <div className="wo-batch-counts" aria-label="任务状态统计">
                        <span className="wo-batch-count-total">共 {batch.workers.length} 项</span>
                        {statusCounts.map((item) => (
                          <span
                            key={item.status}
                            className={`wo-batch-count-chip is-${item.status}`}
                          >
                            {item.label} {item.count}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="wo-batch-actions">
                    {batch.parentSessionId ? (
                      <Link className="button-link" to={`/chat/${batch.parentSessionId}`}>
                        <MessageSquare size={12} />
                        <span>来源对话</span>
                      </Link>
                    ) : null}
                    {isOrchestrationBatchActive(batch) ? (
                      <button
                        type="button"
                        className="wo-action-stop"
                        disabled={cancelBatch.isPending}
                        onClick={() => cancelBatch.mutate({ batchId: batch.batchId, workspaceId })}
                      >
                        <Square size={10} />
                        <span>中止</span>
                      </button>
                    ) : null}
                  </div>
                </header>
                {batch.summaryMd ? (
                  <div className="wo-batch-summary">
                    <ChatMarkdown content={batch.summaryMd} />
                  </div>
                ) : null}
                <div className="wo-workers-grid">
                  {batch.workers.map((worker) => (
                    <WorkerCard
                      key={worker.dispatchId}
                      batch={batch}
                      worker={worker}
                      workspaceId={workspaceId}
                      onSelectPlan={(planRef) => setSelectedPlanRef(planRef)}
                    />
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

      <WorkspaceNonCodeArtifactsPanel
        workspaceId={workspaceId}
        workspaceSlug={workspaceSlug}
        mountedHere={mountedHere}
        selectedPlanRef={selectedPlanRef}
      />

      <div className="wo-sessions-block">
        <div className="wo-sub-head">
          <h3>本机外部 Coding Agent 会话{sessions.length > 0 ? `（${sessions.length}）` : ""}</h3>
        </div>
        {sessionsLoading ? (
          <p className="workspace-session-empty">正在查找会话…</p>
        ) : sessionsError ? (
          <p className="workspace-session-empty">读取会话失败，请稍后重试。</p>
        ) : sessions.length === 0 ? (
          <p className="workspace-session-empty">
            还没有落在这个 Workspace 目录上的外部 Agent 会话。
          </p>
        ) : (
          <div className="workspace-sessions">
            {sessions.map((session) => (
              <div className="workspace-session-row" key={session.tool + ":" + session.id}>
                <button
                  type="button"
                  className="workspace-session"
                  disabled={!session.target || openSession.isPending}
                  onClick={() =>
                    session.target && openSession.mutate({ workspaceId, target: session.target })
                  }
                >
                  <span className="session-tool">{sessionToolLabel(session.tool)}</span>
                  <span className="session-main">
                    <span className="session-headline">
                      <strong>{session.title || session.id}</strong>
                      {session.updatedAt ? <small>{formatStamp(session.updatedAt)}</small> : null}
                    </span>
                    {session.latestSummary ? (
                      <span className="session-digest-summary">
                        {stripMarkdownPreview(session.latestSummary, 180)}
                      </span>
                    ) : null}
                    <span className="session-digest-meta">
                      {session.planCount ? `产出 ${session.planCount} 份 Plan · ` : ""}
                      {session.writtenFilesCount
                        ? `改动 ${session.writtenFilesCount} 个文件`
                        : session.touchedFiles?.length
                          ? `涉及 ${session.touchedFiles.length} 个文件`
                          : ""}
                      {session.pendingOrBlocked ? ` · ${session.pendingOrBlocked}` : ""}
                    </span>
                  </span>
                </button>
                <span className={"session-status " + (session.status || "unknown")}>
                  {sessionStatusLabel(session.status)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
