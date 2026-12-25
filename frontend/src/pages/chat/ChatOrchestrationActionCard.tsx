import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  Clock,
  HelpCircle,
  Loader2,
  Lock,
  Plus,
  Send,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import { ApiClientError } from "../../api/client.ts";
import {
  MANAGED_CLI_PERMISSION_OPTIONS,
  MANAGED_CLI_TOOL_OPTIONS,
  sortToolsByAvailability,
  useLocalSettings,
  type ManagedCliPermissionMode,
  type ManagedCliTool,
} from "../../api/local.ts";
import {
  useAnswerWorkerDecision,
  useOrchestrationBatch,
  useWorkerAgentCatalog,
  workerAgentDisplayName,
  workerTransportLabel,
  type WorkerAgentId,
  type WorkerDispatchStatus,
} from "../../api/workspace-artifacts.ts";
import type { SubAgentInspectTarget } from "./ChatSubAgentCard.tsx";

type EditableWorkerPayload = {
  task_key: string;
  role: string;
  title: string;
  repository_id?: string;
  repository_alias?: string;
  agent_id?: WorkerAgentId;
  tool: ManagedCliTool;
  permission_mode: ManagedCliPermissionMode;
  prompt: string;
  depends_on: string[];
};

const WORKER_AGENT_ID_SET = new Set<string>(["claude", "grok", "codex", "antigravity"]);

function agentIdToLegacyTool(agentId: WorkerAgentId): ManagedCliTool {
  if (agentId === "claude") return "claudecode-cli";
  if (agentId === "grok") return "grok-cli";
  if (agentId === "codex") return "codex-cli";
  return "claudecode-cli";
}

const WORKER_STATUS_LABEL: Record<WorkerDispatchStatus, string> = {
  queued: "排队",
  waiting_lock: "等写锁",
  running: "运行中",
  waiting_decision: "待拍板",
  reviewing: "验收中",
  retrying: "打回重跑",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已中止",
};

function readWorkers(payload: Record<string, unknown>): EditableWorkerPayload[] {
  if (!Array.isArray(payload.workers)) return [];
  return payload.workers.map((raw, idx) => {
    const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      task_key: String(rec.task_key || `w${idx + 1}`),
      role: String(rec.role || `子 Agent ${idx + 1}`),
      title: String(rec.title || ""),
      ...(typeof rec.repository_id === "string" && rec.repository_id
        ? { repository_id: rec.repository_id }
        : {}),
      ...(typeof rec.repository_alias === "string" && rec.repository_alias
        ? { repository_alias: rec.repository_alias }
        : {}),
      ...(typeof rec.agent_id === "string" && WORKER_AGENT_ID_SET.has(rec.agent_id)
        ? { agent_id: rec.agent_id as WorkerAgentId }
        : {}),
      tool: String(rec.tool || "claudecode-cli") as ManagedCliTool,
      permission_mode:
        rec.permission_mode === "plan" || rec.permission_mode === "auto"
          ? rec.permission_mode
          : "edit",
      prompt: String(rec.prompt || ""),
      depends_on: Array.isArray(rec.depends_on)
        ? rec.depends_on.map((d) => String(d).trim()).filter(Boolean)
        : [],
    };
  });
}

export function ChatDispatchWorkersForm({
  payload,
  preview,
  editable,
  busy,
  setPayload,
}: {
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  editable: boolean;
  busy: boolean;
  setPayload: Dispatch<SetStateAction<Record<string, unknown>>>;
}) {
  const localSettings = useLocalSettings();
  const workerCatalog = useWorkerAgentCatalog();
  const orderedTools = sortToolsByAvailability(
    MANAGED_CLI_TOOL_OPTIONS,
    localSettings.data?.toolAvailability,
  );
  const workerAgentsList = workerCatalog.data?.agents ?? [];
  const availableRepos = Array.isArray(preview.available_repositories)
    ? (preview.available_repositories as Array<{ repository_id: string; alias: string }>)
    : [];
  const workers = readWorkers(payload);
  const autoReviewEnabled = Boolean(payload.auto_review_enabled);
  const maxRetries = typeof payload.max_retries === "number" ? payload.max_retries : 1;
  const hasAutoPerm = workers.some((w) => w.permission_mode === "auto");

  function updateWorker(idx: number, patch: Partial<EditableWorkerPayload>) {
    setPayload((current) => {
      const next = readWorkers(current).map((w, i) => (i === idx ? { ...w, ...patch } : w));
      return { ...current, workers: next };
    });
  }

  function removeWorker(idx: number) {
    setPayload((current) => {
      const next = readWorkers(current).filter((_, i) => i !== idx);
      return { ...current, workers: next };
    });
  }

  function addWorker() {
    const defaultTool = orderedTools.find((t) => t.available)?.id ?? "claudecode-cli";
    setPayload((current) => {
      const existing = readWorkers(current);
      const nextIdx = existing.length + 1;
      return {
        ...current,
        workers: [
          ...existing,
          {
            task_key: `w${nextIdx}`,
            role: `子 Agent ${nextIdx}`,
            title: "",
            tool: defaultTool,
            permission_mode: "edit",
            prompt: "",
            depends_on: [],
          },
        ],
      };
    });
  }

  return (
    <div className="chat-card-form wo-chat-form">
      <div className="chat-card-grid">
        <label>
          目标 Workspace
          <input value={String(payload.workspace_slug || preview.workspace_slug || "")} disabled />
        </label>
        <label>
          编排总体目标（选填）
          <input
            aria-label="编排总体目标"
            value={String(payload.goal || "")}
            disabled={!editable || busy}
            onChange={(e) => setPayload((c) => ({ ...c, goal: e.target.value }))}
          />
        </label>
      </div>

      {hasAutoPerm ? (
        <p className="cli-auto-warning" role="status">
          <ShieldAlert size={13} />
          <span>包含全自动高权限（auto）子任务，请确认均运行在隔离开发分支。</span>
        </p>
      ) : null}

      <div className="wo-chat-worker-rows">
        {workers.map((w, idx) => (
          <div key={w.task_key + ":" + idx} className="wo-chat-worker-row">
            <div className="wo-chat-worker-head">
              <code>{w.task_key}</code>
              <input
                aria-label={`任务 ${idx + 1} 角色`}
                value={w.role}
                disabled={!editable || busy}
                placeholder="角色"
                onChange={(e) => updateWorker(idx, { role: e.target.value })}
              />
              {availableRepos.length > 0 ? (
                <select
                  aria-label={`任务 ${idx + 1} 目标仓库`}
                  value={w.repository_id || ""}
                  disabled={!editable || busy}
                  onChange={(e) => {
                    const chosen = availableRepos.find((r) => r.repository_id === e.target.value);
                    updateWorker(idx, {
                      repository_id: chosen?.repository_id,
                      repository_alias: chosen?.alias,
                    });
                  }}
                >
                  <option value="">整 Workspace</option>
                  {availableRepos.map((r) => (
                    <option key={r.repository_id} value={r.repository_id}>
                      {r.alias}
                    </option>
                  ))}
                </select>
              ) : null}
              <select
                aria-label={`任务 ${idx + 1} CLI 引擎`}
                value={w.agent_id ? `agent:${w.agent_id}` : w.tool}
                disabled={!editable || busy}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw.startsWith("agent:")) {
                    const aid = raw.slice("agent:".length) as WorkerAgentId;
                    updateWorker(idx, { agent_id: aid, tool: agentIdToLegacyTool(aid) });
                  } else {
                    updateWorker(idx, { agent_id: undefined, tool: raw as ManagedCliTool });
                  }
                }}
              >
                {workerAgentsList.length > 0 ? (
                  <optgroup label="统一 Worker 驱动（ACP-First）">
                    {workerAgentsList.map((a) => (
                      <option
                        key={`agent:${a.agentId}`}
                        value={`agent:${a.agentId}`}
                        disabled={!a.available}
                      >
                        {a.shortLabel} [{workerTransportLabel(a.activeTransport)}]
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                <optgroup label="传统本机 CLI">
                  {orderedTools.map((opt) => (
                    <option key={opt.id} value={opt.id} disabled={!opt.available}>
                      {opt.label}
                      {opt.available ? "" : "（未安装）"}
                    </option>
                  ))}
                </optgroup>
              </select>
              <select
                aria-label={`任务 ${idx + 1} 权限档位`}
                value={w.permission_mode}
                disabled={!editable || busy}
                onChange={(e) =>
                  updateWorker(idx, {
                    permission_mode: e.target.value as ManagedCliPermissionMode,
                  })
                }
              >
                {MANAGED_CLI_PERMISSION_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {editable && workers.length > 1 ? (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`删除子任务 ${idx + 1}`}
                  onClick={() => removeWorker(idx)}
                >
                  <Trash2 size={12} />
                </button>
              ) : null}
            </div>
            <textarea
              rows={2}
              aria-label={`任务 ${idx + 1} 指令`}
              value={w.prompt}
              disabled={!editable || busy}
              onChange={(e) => updateWorker(idx, { prompt: e.target.value })}
            />
          </div>
        ))}
      </div>

      <div className="wo-chat-policy-bar">
        {editable ? (
          <button type="button" disabled={busy} onClick={addWorker}>
            <Plus size={12} /> 新增子任务
          </button>
        ) : null}
        <label className="chat-card-checkbox">
          <input
            type="checkbox"
            checked={autoReviewEnabled}
            disabled={!editable || busy}
            onChange={(e) => setPayload((c) => ({ ...c, auto_review_enabled: e.target.checked }))}
          />
          <span>允许主 Agent 完工后自动验收并按需打回修补</span>
        </label>
        {autoReviewEnabled ? (
          <select
            aria-label="自动验收打回最大轮数"
            value={maxRetries}
            disabled={!editable || busy}
            onChange={(e) =>
              setPayload((c) => ({ ...c, max_retries: Number(e.target.value) || 1 }))
            }
          >
            <option value={1}>最多打回 1 轮</option>
            <option value={2}>最多打回 2 轮</option>
            <option value={3}>最多打回 3 轮</option>
          </select>
        ) : null}
      </div>
    </div>
  );
}

/** 编排卡片执行后在 Chat 气泡内原位展示实时多子 Agent 进度与 Decision Gate 拍板操作。 */
export function ChatOrchestrationLiveView({
  batchId,
  workspaceId,
  onInspectSubAgent,
}: {
  batchId: string;
  workspaceId: string;
  onInspectSubAgent?: (target: SubAgentInspectTarget) => void;
}) {
  const queryClient = useQueryClient();
  const batchQuery = useOrchestrationBatch(batchId, Boolean(batchId));
  const answerDecision = useAnswerWorkerDecision();
  const [answerById, setAnswerById] = useState<Record<string, string>>({});
  const prevBatchStatusRef = useRef<string | undefined>(undefined);

  const batch = batchQuery.data?.batch;

  // 子 Agent 批次从活跃态到达终态时，立即刷新当前对话与活跃运行列表，确保后端事件自动唤醒的主 Agent 回复无缝出现
  useEffect(() => {
    const currentStatus = batch?.status;
    const prevStatus = prevBatchStatusRef.current;
    prevBatchStatusRef.current = currentStatus;
    const wasActive =
      prevStatus === "planned" ||
      prevStatus === "running" ||
      prevStatus === "waiting_decision" ||
      prevStatus === "reviewing";
    const isTerminal =
      currentStatus === "completed" ||
      currentStatus === "partial_failed" ||
      currentStatus === "cancelled";
    if (!wasActive || !isTerminal) return;
    const refreshChat = () => {
      void queryClient.invalidateQueries({ queryKey: ["chat-session"] });
      void queryClient.invalidateQueries({ queryKey: ["agent-active-sessions"] });
      void queryClient.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
    };
    refreshChat();
    const timer = window.setTimeout(refreshChat, 1200);
    return () => window.clearTimeout(timer);
  }, [batch?.status, queryClient]);

  if (batchQuery.isLoading) {
    return (
      <div className="cli-thread-loading">
        <Loader2 size={13} className="chat-step-spin" />
        <span>正在同步多子 Agent 编排状态…</span>
      </div>
    );
  }
  if (!batch) return null;

  const pendingDecisions = batch.decisions.filter((d) => d.status === "pending");

  async function submitDecision(decisionId: string, answer: string) {
    if (!answer.trim()) return;
    await answerDecision.mutateAsync({
      decisionId,
      answer: answer.trim(),
      workspaceId,
      batchId,
    });
    setAnswerById((prev) => ({ ...prev, [decisionId]: "" }));
  }

  return (
    <div className="wo-chat-live" aria-label={`编排批次实时状态：${batch.title}`}>
      {pendingDecisions.length > 0 ? (
        <div className="wo-chat-decisions">
          {pendingDecisions.map((d) => (
            <div key={d.decisionId} className="wo-decision-card is-compact">
              <div className="wo-decision-head">
                <HelpCircle size={13} />
                <strong>
                  [{d.workerRole}] 等待拍板：{d.question}
                </strong>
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
                  value={answerById[d.decisionId] || ""}
                  placeholder="输入拍板答复以唤醒子 Agent…"
                  onChange={(e) =>
                    setAnswerById((prev) => ({ ...prev, [d.decisionId]: e.target.value }))
                  }
                />
                <button
                  type="button"
                  className="primary"
                  disabled={answerDecision.isPending || !(answerById[d.decisionId] || "").trim()}
                  onClick={() => void submitDecision(d.decisionId, answerById[d.decisionId] || "")}
                >
                  <Send size={11} /> 回复
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="wo-chat-live-workers">
        {batch.workers.map((w) => {
          const planEntries = w.livePlanEntries ?? [];
          const completedPlan = planEntries.filter((e) => e.status === "completed").length;
          const engineLabel = workerAgentDisplayName(w.agentId, w.tool);
          const rowContent = (
            <>
              <span className={`wo-status-badge is-${w.status}`}>
                {w.status === "running" || w.status === "reviewing" ? (
                  <Loader2 size={11} className="chat-step-spin" />
                ) : w.status === "waiting_lock" ? (
                  <Lock size={11} />
                ) : w.status === "succeeded" ? (
                  <CheckCircle2 size={11} />
                ) : w.status === "failed" ? (
                  <AlertCircle size={11} />
                ) : (
                  <Clock size={11} />
                )}
                <span>{WORKER_STATUS_LABEL[w.status]}</span>
              </span>
              <strong>{w.role}</strong>
              <span className="wo-chat-live-title">{w.title}</span>
              {w.agentId ? (
                <span className="wa-tag">
                  {engineLabel}
                  {w.transport ? ` · ${workerTransportLabel(w.transport)}` : ""}
                </span>
              ) : null}
              {w.repositoryAlias ? <code>{w.repositoryAlias}</code> : null}
              {planEntries.length > 0 ? (
                <span className="wa-tag is-adopted">
                  Plan {completedPlan}/{planEntries.length}
                </span>
              ) : w.reportedPlans.length > 0 ? (
                <span className="wa-tag is-adopted">{w.reportedPlans.length} 份 Plan</span>
              ) : null}
              {onInspectSubAgent ? (
                <span className="wo-chat-live-cta" aria-hidden="true">
                  <span>详情</span>
                  <ChevronRight size={12} />
                </span>
              ) : null}
            </>
          );

          if (onInspectSubAgent) {
            return (
              <button
                key={w.dispatchId}
                type="button"
                className={`wo-chat-live-row is-${w.status} is-clickable`}
                aria-label={`查看子 Agent 执行详情：${w.role} ${w.title}`}
                onClick={() =>
                  onInspectSubAgent({
                    kind: "cli_worker",
                    title: w.title || w.role,
                    engine: engineLabel,
                    role: w.role,
                    repositoryAlias: w.repositoryAlias,
                    batchId: batch.batchId,
                    dispatchId: w.dispatchId,
                    workspaceId: workspaceId || batch.workspaceId,
                  })
                }
              >
                {rowContent}
              </button>
            );
          }

          return (
            <div key={w.dispatchId} className={`wo-chat-live-row is-${w.status}`}>
              {rowContent}
            </div>
          );
        })}
      </div>

      {answerDecision.error instanceof ApiClientError ? (
        <p className="chat-card-error" role="alert">
          {answerDecision.error.message}
        </p>
      ) : null}

      <div className="wo-chat-live-links">
        <Link className="button-link" to={`/workspaces/${workspaceId}?tab=changes`}>
          <span>查看多仓 Changes</span>
          <ArrowRight size={12} />
        </Link>
        <Link className="button-link" to={`/workspaces/${workspaceId}?tab=agents`}>
          <span>打开 Agent 与产出</span>
          <ArrowRight size={12} />
        </Link>
      </div>
    </div>
  );
}
