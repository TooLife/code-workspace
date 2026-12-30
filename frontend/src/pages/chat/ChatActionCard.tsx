import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Play,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useCancelActionCard, useExecuteActionCard, type ChatActionCard } from "../../api/chat.ts";
import { useRepositories } from "../../api/hooks.ts";
import { ManagedCliThreadView } from "../../components/ManagedCliThreadView.tsx";
import { SystemUpdateProgress } from "../../components/SystemUpdateProgress.tsx";
import {
  ActionIntentIcon,
  ChatCoreActionForms,
  CopyablePathChip,
  createDefaultRepoEntry,
  fetchReleasePlanPreviewData,
  fetchSchedulePreviewData,
} from "./ChatCoreActionForms.tsx";
import { ChatOrchestrationLiveView } from "./ChatOrchestrationActionCard.tsx";
import type { SubAgentInspectTarget } from "./ChatSubAgentCard.tsx";
import { ChatSystemControlBody, ChatSystemControlReceiptCard } from "./ChatSystemControlCard.tsx";
import { ChatTaskPlanCard } from "./ChatTaskPlanCard.tsx";
import { ChatUpdateActionForms, type EditableRepoEntry } from "./ChatUpdateActionForms.tsx";
import { ChatUserConfigCard } from "./ChatUserConfigCard.tsx";
import { ChatWorkflowActionForms } from "./ChatWorkflowActionForms.tsx";

const STATUS_LABEL: Record<ChatActionCard["status"], string> = {
  pending: "待确认",
  executing: "执行中",
  succeeded: "已完成",
  partial_failed: "部分完成",
  failed: "执行失败",
  cancelled: "已取消",
};

const UPDATE_INTENTS = new Set<ChatActionCard["intent"]>([
  "update_requirement",
  "update_workspace",
  "update_release",
  "update_repository",
]);

const WORKFLOW_INTENTS = new Set<ChatActionCard["intent"]>([
  "open_workspace_tool",
  "dispatch_workers",
  "archive_release",
  "send_notification",
  "manage_repository_group",
  "call_mcp_tool",
  "upsert_mcp_server",
  "system_upgrade",
  "configure_user",
  "create_handoff",
  "send_team_reminder",
  "start_deploy_watch",
]);

export type CheckpointResumeRequest = {
  threadId: string;
  cardId: string;
  mode: "auto" | "manual";
};

export type LocalActionCardExecution = {
  onExecute: (payload: Record<string, unknown>) => Promise<void> | void;
  onCancel?: () => void;
  onDismissStandalone?: () => void;
  busy?: boolean;
  error?: string;
};

export function ChatActionCardView({
  card,
  onResumeCheckpoint,
  hasInterruptedCheckpoint,
  resumeBusy,
  siblingPendingSameThread,
  localExecution,
  onQuickFollowUp,
  onInspectSubAgent,
}: {
  card: ChatActionCard;
  onResumeCheckpoint?: (req: CheckpointResumeRequest) => void;
  hasInterruptedCheckpoint?: boolean;
  resumeBusy?: boolean;
  siblingPendingSameThread?: boolean;
  localExecution?: LocalActionCardExecution;
  onQuickFollowUp?: (action: { prompt?: string; skillId?: string }) => void;
  onInspectSubAgent?: (target: SubAgentInspectTarget) => void;
}) {
  if (card.intent === "task_plan") {
    return (
      <ChatTaskPlanCard
        card={card}
        onResumeCheckpoint={onResumeCheckpoint}
        hasInterruptedCheckpoint={hasInterruptedCheckpoint}
        resumeBusy={resumeBusy}
        siblingPendingSameThread={siblingPendingSameThread}
        onInspectSubAgent={onInspectSubAgent}
      />
    );
  }
  if (card.intent === "system_control" && Boolean(card.preview?.quick_receipt)) {
    return <ChatSystemControlReceiptCard card={card} />;
  }
  return (
    <SingleActionCardView
      card={card}
      onResumeCheckpoint={onResumeCheckpoint}
      hasInterruptedCheckpoint={hasInterruptedCheckpoint}
      resumeBusy={resumeBusy}
      siblingPendingSameThread={siblingPendingSameThread}
      localExecution={localExecution}
      onQuickFollowUp={onQuickFollowUp}
      onInspectSubAgent={onInspectSubAgent}
    />
  );
}

function SingleActionCardView({
  card,
  onResumeCheckpoint,
  hasInterruptedCheckpoint,
  resumeBusy,
  siblingPendingSameThread,
  localExecution,
  onQuickFollowUp,
  onInspectSubAgent,
}: {
  card: ChatActionCard;
  onResumeCheckpoint?: (req: CheckpointResumeRequest) => void;
  hasInterruptedCheckpoint?: boolean;
  resumeBusy?: boolean;
  siblingPendingSameThread?: boolean;
  localExecution?: LocalActionCardExecution;
  onQuickFollowUp?: (action: { prompt?: string; skillId?: string }) => void;
  onInspectSubAgent?: (target: SubAgentInspectTarget) => void;
}) {
  const execute = useExecuteActionCard();
  const cancel = useCancelActionCard();
  const repositories = useRepositories(100);
  const [payload, setPayload] = useState<Record<string, unknown>>(() => ({ ...card.payload }));
  const [preview, setPreview] = useState<Record<string, unknown>>(() => ({ ...card.preview }));
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const previewSeqRef = useRef(0);

  useEffect(() => {
    setPayload({ ...card.payload });
    setPreview({ ...card.preview });
    setPreviewError("");
  }, [card.id, card.updated_at, card.status]);

  const editable = card.status === "pending" || card.status === "failed";
  const busy = localExecution
    ? Boolean(localExecution.busy) || card.status === "executing"
    : execute.isPending || cancel.isPending || card.status === "executing";
  const resultHref = typeof card.result?.href === "string" ? card.result.href : "";
  const resultLabel = typeof card.result?.label === "string" ? card.result.label : "查看详情";
  const checkpointThreadId =
    typeof card.preview?.checkpoint_thread_id === "string"
      ? card.preview.checkpoint_thread_id.trim()
      : "";
  const waitingBatchId =
    typeof card.preview?.waiting_batch_id === "string" ? card.preview.waiting_batch_id.trim() : "";
  const isAutonomousReceipt = Boolean(card.preview?.autonomous_receipt);
  const autoResumeOnApprove = Boolean(
    checkpointThreadId && card.preview?.auto_resume_on_approve !== false,
  );
  const canManualResumeCheckpoint = Boolean(
    checkpointThreadId &&
    hasInterruptedCheckpoint &&
    onResumeCheckpoint &&
    !siblingPendingSameThread &&
    (card.status === "succeeded" || card.status === "failed" || card.status === "cancelled"),
  );

  async function refreshSchedulePreview(nextDate: string) {
    const reqId = String(payload.requirement_id || "");
    const seq = ++previewSeqRef.current;
    setPayload((current) => {
      const { expected_release_id: _ignored, ...rest } = current;
      return { ...rest, release_date: nextDate, token: "" };
    });
    setPreviewError("");
    if (!reqId || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    try {
      const next = await fetchSchedulePreviewData(reqId, nextDate);
      if (seq !== previewSeqRef.current) return;
      const hasExpected = Object.prototype.hasOwnProperty.call(next, "expected_release_id");
      setPayload((current) => ({
        ...current,
        release_date: nextDate,
        token: next.token,
        ...(hasExpected ? { expected_release_id: next.expected_release_id ?? null } : {}),
      }));
      setPreview({ summary: next.summary, changes: next.changes });
    } catch (failure) {
      if (seq !== previewSeqRef.current) return;
      setPreviewError(failure instanceof Error ? failure.message : "预览版本号失败");
    } finally {
      if (seq === previewSeqRef.current) setPreviewLoading(false);
    }
  }

  async function refreshReleasePlanPreview(nextDate: string) {
    const releaseId = String(payload.release_id || "");
    const seq = ++previewSeqRef.current;
    setPayload((current) => ({ ...current, release_date: nextDate, token: "" }));
    setPreviewError("");
    if (!releaseId || (nextDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDate))) {
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    try {
      const next = await fetchReleasePlanPreviewData(releaseId, nextDate);
      if (seq !== previewSeqRef.current) return;
      setPayload((current) => ({ ...current, release_date: nextDate, token: next.token }));
      setPreview((current) => ({
        ...current,
        summary: next.summary,
        merged: Boolean(next.merged),
        target_name: next.name || "",
        rename_changes: next.changes || [],
      }));
    } catch (failure) {
      if (seq !== previewSeqRef.current) return;
      setPreviewError(failure instanceof Error ? failure.message : "预览版本计划失败");
    } finally {
      if (seq === previewSeqRef.current) setPreviewLoading(false);
    }
  }

  const repoEntries: EditableRepoEntry[] = Array.isArray(payload.repositories)
    ? (payload.repositories as EditableRepoEntry[])
    : [];
  const allRepos = repositories.data?.items ?? [];

  function updateRepoEntry(index: number, patch: Partial<EditableRepoEntry>) {
    const next = repoEntries.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    setPayload((current) => ({ ...current, repositories: next }));
  }

  function removeRepoEntry(index: number) {
    setPayload((current) => ({
      ...current,
      repositories: repoEntries.filter((_item, idx) => idx !== index),
    }));
  }

  function addRepoEntry(repositoryId: string) {
    const repo = allRepos.find((item) => item.id === repositoryId);
    if (!repo || repoEntries.some((item) => item.repository_id === repo.id)) return;
    setPayload((current) => ({
      ...current,
      repositories: [...repoEntries, createDefaultRepoEntry(repo)],
    }));
  }

  const deleteWarnings: string[] = Array.isArray(preview.warnings)
    ? (preview.warnings as string[])
    : [];
  const isDeleteRequirement = card.intent === "delete_requirement";
  const isDeleteWorkspace = card.intent === "delete_workspace";
  const isUpdateIntent = UPDATE_INTENTS.has(card.intent);
  const isWorkflowIntent = WORKFLOW_INTENTS.has(card.intent);
  const isReleaseMerge = card.intent === "update_release" && Boolean(preview.merged);
  const isSendNotification = card.intent === "send_notification";
  const isDeleteRepoGroup =
    card.intent === "manage_repository_group" && payload.action === "delete";
  const notifyNeedsStaleConfirm = isSendNotification && Boolean(preview.stale);
  const notifyNeedsRepeatConfirm = isSendNotification && Boolean(preview.already_sent);
  const isSystemUpgrade = card.intent === "system_upgrade";
  const isConfigureUser = card.intent === "configure_user";
  const configureUserMissingMember = isConfigureUser && !String(payload.member || "").trim();
  const collabMissingFields =
    (card.intent === "create_handoff" &&
      (!String(payload.to_member || "").trim() || !String(payload.title || "").trim())) ||
    (card.intent === "send_team_reminder" &&
      (!Array.isArray(payload.target_members) ||
        payload.target_members.length === 0 ||
        !String(payload.content || "").trim())) ||
    (card.intent === "start_deploy_watch" && !String(payload.repo_alias || "").trim());
  const upgradeNeedsRemoteSchemaAck =
    isSystemUpgrade && Boolean(preview.requires_remote_schema_ack);
  const upgradeActiveTasksTotal = isSystemUpgrade
    ? Number((preview.active_tasks as { total?: number } | undefined)?.total || 0)
    : 0;
  const reqDeleteMode = payload.mode === "permanent" ? "permanent" : "cancel";
  const wsMountedHere = Boolean(preview.mounted_here);
  const wsRequiresConfirmation =
    Boolean(preview.requires_confirmation) && deleteWarnings.length > 0;
  const isDispatchWorkers = card.intent === "dispatch_workers";
  const dispatchWorkersList = Array.isArray(payload.workers)
    ? (payload.workers as Array<{ permission_mode?: string }>)
    : [];
  const dispatchWorkersMissing = isDispatchWorkers && dispatchWorkersList.length === 0;
  const dispatchWorkersHasAuto =
    isDispatchWorkers && dispatchWorkersList.some((w) => w.permission_mode === "auto");
  const isDangerousAction =
    (isDeleteRequirement && reqDeleteMode === "permanent") ||
    isDeleteWorkspace ||
    isReleaseMerge ||
    card.intent === "archive_release" ||
    isDeleteRepoGroup ||
    (card.intent === "system_control" && preview.risk_level === "high") ||
    (card.intent === "open_workspace_tool" &&
      payload.run_mode === "managed" &&
      payload.permission_mode === "auto") ||
    dispatchWorkersHasAuto;
  const confirmDisabled =
    busy ||
    previewLoading ||
    Boolean(previewError) ||
    configureUserMissingMember ||
    collabMissingFields ||
    dispatchWorkersMissing ||
    (isDeleteWorkspace && wsRequiresConfirmation && !Boolean(payload.discard_changes)) ||
    (notifyNeedsStaleConfirm && !Boolean(payload.confirm_stale)) ||
    (notifyNeedsRepeatConfirm && !Boolean(payload.confirm_repeat)) ||
    (upgradeNeedsRemoteSchemaAck && !Boolean(payload.confirm_remote_schema)) ||
    (upgradeActiveTasksTotal > 0 && !Boolean(payload.force_cancel_active_tasks));

  const confirmLabel = (() => {
    if (busy) return "执行中…";
    const retry = card.status === "failed";
    if (isDeleteRequirement) {
      return reqDeleteMode === "permanent"
        ? retry
          ? "重试彻底删除"
          : "确认彻底删除"
        : retry
          ? "重试取消需求"
          : "确认取消需求";
    }
    if (isDeleteWorkspace) {
      if (wsRequiresConfirmation) return "确认丢弃改动并删除";
      if (wsMountedHere) {
        return Boolean(payload.delete_definition) ? "确认删除副本及定义" : "确认移除本机副本";
      }
      return "确认删除 Workspace";
    }
    if (isReleaseMerge) return retry ? "重试合并版本" : "确认合并版本";
    if (isUpdateIntent) return retry ? "重试保存修改" : "确认保存修改";
    if (card.intent === "save_repo_summary") return retry ? "重试保存摘要" : "确认保存摘要";
    if (card.intent === "save_push_plan") return retry ? "重试保存推送计划" : "确认保存推送计划";
    if (card.intent === "open_workspace_tool") return retry ? "重试打开工具" : "确认打开工具";
    if (card.intent === "dispatch_workers") return retry ? "重试启动编排" : "确认启动编排";
    if (card.intent === "archive_release") return retry ? "重试归档版本" : "确认归档版本";
    if (isSendNotification) return retry ? "重试发送通知" : "确认发送通知";
    if (card.intent === "manage_repository_group") {
      if (isDeleteRepoGroup) return retry ? "重试删除分组" : "确认删除分组";
      return retry ? "重试保存分组" : "确认保存分组";
    }
    if (card.intent === "call_mcp_tool") return retry ? "重试调用 MCP" : "确认调用 MCP";
    if (card.intent === "upsert_mcp_server") {
      return Boolean(preview.is_update)
        ? retry
          ? "重试更新 MCP"
          : "确认更新 MCP"
        : retry
          ? "重试添加 MCP"
          : "确认添加 MCP";
    }
    if (card.intent === "system_upgrade") {
      return retry ? "重试安装并重启" : "确认安装并重启";
    }
    if (card.intent === "configure_user") {
      return retry ? "重试保存并接入" : "保存并接入";
    }
    if (card.intent === "create_handoff") {
      return retry ? "重试发送交付单" : "确认发送交付单";
    }
    if (card.intent === "send_team_reminder") {
      return retry ? "重试发送群提醒" : "确认发送群 @提醒";
    }
    if (card.intent === "start_deploy_watch") {
      return retry ? "重试启动追踪" : "确认启动追踪";
    }
    return retry ? "重试执行" : "确认执行";
  })();

  const mutationError = localExecution
    ? localExecution.error || ""
    : execute.error instanceof Error
      ? execute.error.message
      : cancel.error instanceof Error
        ? cancel.error.message
        : "";
  const visibleError = card.error_message || mutationError;

  return (
    <article
      className={`chat-action-card is-${card.status}${isDangerousAction ? " is-danger-intent" : ""}`}
      aria-label={`操作确认卡片：${card.title}`}
    >
      <header className="chat-action-card-header">
        <div className="chat-action-card-title">
          <ActionIntentIcon intent={card.intent} />
          <strong>{card.title}</strong>
        </div>
        <span className={`chat-action-status is-${card.status}`}>
          {card.status === "executing" ? <Loader2 size={12} className="chat-step-spin" /> : null}
          {card.status === "succeeded" ? <CheckCircle2 size={12} /> : null}
          {card.status === "failed" || card.status === "partial_failed" ? (
            <AlertCircle size={12} />
          ) : null}
          {card.status === "cancelled" ? <XCircle size={12} /> : null}
          {isAutonomousReceipt && card.status === "succeeded"
            ? "已自主完成"
            : STATUS_LABEL[card.status]}
        </span>
      </header>

      <div className="chat-action-card-body">
        {card.intent === "open_workspace_tool" &&
        card.status === "succeeded" &&
        card.result?.run_mode === "managed" &&
        typeof card.result?.run_id === "string" ? (
          <details className="cli-dispatch-params-fold">
            <summary>
              查看派发参数（{String(payload.workspace_slug || preview.workspace_slug || "")} ·{" "}
              {String(payload.ide || "")} · {String(payload.permission_mode || "edit")}）
            </summary>
            <ChatWorkflowActionForms
              intent={card.intent}
              payload={payload}
              preview={preview}
              editable={editable}
              busy={busy}
              setPayload={setPayload}
            />
          </details>
        ) : card.intent === "dispatch_workers" &&
          card.status === "succeeded" &&
          typeof card.result?.batch_id === "string" ? (
          <details className="cli-dispatch-params-fold">
            <summary>
              查看编排参数（{String(payload.workspace_slug || preview.workspace_slug || "")} · 共{" "}
              {dispatchWorkersList.length} 个子 Agent）
            </summary>
            <ChatWorkflowActionForms
              intent={card.intent}
              payload={payload}
              preview={preview}
              editable={editable}
              busy={busy}
              setPayload={setPayload}
            />
          </details>
        ) : isUpdateIntent ? (
          <ChatUpdateActionForms
            intent={card.intent}
            payload={payload}
            preview={preview}
            setPayload={setPayload}
            setPreview={setPreview}
            editable={editable}
            busy={busy}
            allRepos={allRepos}
            repoEntries={repoEntries}
            addRepoEntry={addRepoEntry}
            updateRepoEntry={updateRepoEntry}
            removeRepoEntry={removeRepoEntry}
            previewLoading={previewLoading}
            previewError={previewError}
            refreshReleasePlanPreview={refreshReleasePlanPreview}
          />
        ) : isConfigureUser ? (
          <ChatUserConfigCard
            status={card.status}
            payload={payload}
            preview={preview}
            result={card.result || {}}
            editable={editable}
            busy={busy}
            setPayload={setPayload}
            onDismissStandalone={
              localExecution?.onDismissStandalone ??
              (Boolean(preview.is_onboarding)
                ? () =>
                    execute.mutate({
                      cardId: card.id,
                      payload: { ...payload, onboarding_dismissed: true },
                    })
                : undefined)
            }
            onQuickFollowUp={onQuickFollowUp}
          />
        ) : card.intent === "system_control" ? (
          <ChatSystemControlBody
            preview={preview}
            result={card.result || {}}
            status={card.status}
          />
        ) : isWorkflowIntent ? (
          <ChatWorkflowActionForms
            intent={card.intent}
            payload={payload}
            preview={preview}
            editable={editable}
            busy={busy}
            setPayload={setPayload}
          />
        ) : (
          <ChatCoreActionForms
            intent={card.intent}
            payload={payload}
            preview={preview}
            editable={editable}
            busy={busy}
            allRepos={allRepos}
            repoEntries={repoEntries}
            setPayload={setPayload}
            addRepoEntry={addRepoEntry}
            updateRepoEntry={updateRepoEntry}
            removeRepoEntry={removeRepoEntry}
            previewLoading={previewLoading}
            previewError={previewError}
            refreshSchedulePreview={refreshSchedulePreview}
            resolvedPath={
              card.status === "succeeded" && typeof card.result?.path === "string"
                ? card.result.path
                : ""
            }
          />
        )}

        {visibleError ? (
          <p className="chat-card-error" role="alert">
            {visibleError}
          </p>
        ) : null}
        {card.status === "succeeded" &&
        typeof card.result?.path === "string" &&
        card.result.path ? (
          <CopyablePathChip path={card.result.path} label="本机路径" />
        ) : null}
        {card.status === "succeeded" &&
        typeof card.result?.brief_path === "string" &&
        card.result.brief_path ? (
          <p className="chat-card-meta">
            已写入交接简报：<code>{card.result.brief_path}</code>
            {card.result?.injected_prompt ? " · 已免复制自动注入开局提示词" : ""}
            {card.result?.copied_prompt
              ? " · 已复制开局指令到剪贴板（切到目标窗口 ⌘V / Ctrl+V 即可发送）"
              : ""}
          </p>
        ) : null}
        {card.status === "succeeded" &&
        !(typeof card.result?.brief_path === "string" && card.result.brief_path) &&
        card.result?.copied_prompt ? (
          <p className="chat-card-meta">
            已复制开局指令到剪贴板（切到目标窗口 ⌘V / Ctrl+V 即可发送）
          </p>
        ) : null}
        {card.status === "succeeded" &&
        typeof card.result?.run_id === "string" &&
        card.result.run_id ? (
          <ManagedCliThreadView
            workspaceId={String(card.result.workspace_id || payload.workspace_id || "")}
            rootRunId={card.result.run_id}
            compact
          />
        ) : null}
        {card.status === "succeeded" &&
        card.intent === "dispatch_workers" &&
        typeof card.result?.batch_id === "string" &&
        card.result.batch_id ? (
          <ChatOrchestrationLiveView
            batchId={card.result.batch_id}
            workspaceId={String(card.result.workspace_id || payload.workspace_id || "")}
            onInspectSubAgent={onInspectSubAgent}
          />
        ) : null}
        {card.status === "succeeded" &&
        card.intent === "call_mcp_tool" &&
        typeof card.result?.text === "string" &&
        card.result.text ? (
          <pre className="chat-notify-preview">{card.result.text.slice(0, 1200)}</pre>
        ) : null}
        {card.status === "succeeded" && card.intent === "upsert_mcp_server" ? (
          <p className="chat-card-meta">
            {typeof card.result?.probe_error === "string" && card.result.probe_error
              ? `已保存到本机客户端；首次探测未就绪：${card.result.probe_error}`
              : `已保存到本机客户端，探测到 ${Number(card.result?.tool_count || 0)} 个可用工具${
                  Array.isArray(card.result?.tool_names) && card.result.tool_names.length
                    ? `（${(card.result.tool_names as string[]).slice(0, 5).join("、")}）`
                    : ""
                }，下一轮对话即可直接使用。`}
          </p>
        ) : null}
        {card.status === "executing" && card.intent === "system_upgrade" ? (
          <SystemUpdateProgress
            previousBootId={String(card.result?.previous_boot_id || "")}
            targetVersion={String(
              card.result?.target_version || preview.target_version || payload.target_tag || "",
            )}
            compact
          />
        ) : null}
        {card.status === "succeeded" && card.intent === "system_upgrade" ? (
          <p className="chat-card-meta">
            已完成系统升级：
            <code>v{String(card.result?.from_version || preview.from_version || "")}</code> →{" "}
            <code>v{String(card.result?.to_version || preview.target_version || "")}</code>
            {Array.isArray(card.result?.applied_migrations) &&
            card.result.applied_migrations.length > 0
              ? ` · 已应用表结构迁移：${(card.result.applied_migrations as string[]).join("、")}`
              : ""}
            {typeof card.result?.backup_path === "string" && card.result.backup_path
              ? ` · 备份：${card.result.backup_path}`
              : ""}
          </p>
        ) : null}
        {card.status === "succeeded" && card.intent === "create_handoff" ? (
          <p className="chat-card-meta">
            已创建交付给{" "}
            <strong>{String(card.result?.to_display_name || card.result?.to_member || "")}</strong>{" "}
            的 Agent 交付单（
            {card.result?.handoff_status === "waiting_deploy"
              ? "等待关联部署成功后自动解锁"
              : "已投递至对方协作收件箱"}
            ）
            {Array.isArray(card.result?.missing_im_handles) &&
            card.result.missing_im_handles.length > 0
              ? ` · 提示：${(card.result.missing_im_handles as string[]).join("、")} 尚未配置 IM 账号`
              : ""}
          </p>
        ) : null}
        {card.status === "succeeded" && card.intent === "send_team_reminder" ? (
          <p className="chat-card-meta">
            {String(card.result?.message || "已发送公共群提醒")}
            {Array.isArray(card.result?.missing_im_handles) &&
            card.result.missing_im_handles.length > 0
              ? `（未配 IM 账号已降级文本：${(card.result.missing_im_handles as string[]).join("、")}）`
              : ""}
          </p>
        ) : null}
        {card.status === "succeeded" && card.intent === "start_deploy_watch" ? (
          <p className="chat-card-meta">
            已启动 <code>{String(card.result?.repo_alias || payload.repo_alias || "")}</code>（
            <code>{String(card.result?.environment || payload.environment || "test")}</code>
            ）构建部署追踪，终态后将自动群内提醒。
          </p>
        ) : null}
        {card.status === "pending" && autoResumeOnApprove ? (
          <p className="chat-card-meta">
            确认执行后将自动把结果回填至 Checkpointer 检查点并继续后续推理。
          </p>
        ) : null}
        {card.status === "succeeded" && waitingBatchId && hasInterruptedCheckpoint ? (
          <p className="chat-card-meta">
            主 Agent 已挂起等待此子 Agent 批次，全部完成后将自动唤醒汇总并继续后续步骤。
          </p>
        ) : null}
      </div>

      <footer className="chat-action-card-footer">
        {editable ? (
          <>
            {!localExecution || localExecution.onCancel ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  localExecution ? localExecution.onCancel?.() : cancel.mutate(card.id)
                }
              >
                取消
              </button>
            ) : null}
            <button
              type="button"
              className={isDangerousAction ? "danger" : "primary"}
              disabled={confirmDisabled}
              onClick={() => {
                if (localExecution) {
                  void localExecution.onExecute(payload);
                  return;
                }
                execute.mutate(
                  { cardId: card.id, payload },
                  {
                    onSuccess: (updatedCard) => {
                      if (
                        updatedCard.status === "succeeded" &&
                        autoResumeOnApprove &&
                        checkpointThreadId &&
                        !siblingPendingSameThread
                      ) {
                        onResumeCheckpoint?.({
                          threadId: checkpointThreadId,
                          cardId: updatedCard.id,
                          mode: "auto",
                        });
                      }
                    },
                  },
                );
              }}
            >
              {confirmLabel}
            </button>
          </>
        ) : null}

        {checkpointThreadId &&
        hasInterruptedCheckpoint &&
        siblingPendingSameThread &&
        (card.status === "succeeded" || card.status === "failed" || card.status === "cancelled") ? (
          <span className="chat-card-meta">等待同轮其余确认卡片完成后自动续跑</span>
        ) : null}

        {canManualResumeCheckpoint ? (
          <button
            type="button"
            className={card.status === "succeeded" && !waitingBatchId ? "primary" : undefined}
            disabled={busy || Boolean(resumeBusy)}
            onClick={() =>
              onResumeCheckpoint?.({
                threadId: checkpointThreadId,
                cardId: card.id,
                mode: "manual",
              })
            }
          >
            <Play size={13} />
            {resumeBusy
              ? "断点恢复中…"
              : waitingBatchId
                ? "检查完工并继续"
                : card.status === "failed"
                  ? "反馈报错并从断点继续"
                  : card.status === "cancelled"
                    ? "告知 Agent 已取消并继续"
                    : "从断点继续推理"}
          </button>
        ) : null}

        {card.status === "partial_failed" ? (
          <>
            {resultHref ? (
              <Link className="chat-card-link" to={resultHref}>
                {resultLabel} <ArrowRight size={13} />
              </Link>
            ) : null}
            <button
              type="button"
              className={isDeleteWorkspace ? "danger" : "primary"}
              disabled={busy}
              onClick={() =>
                execute.mutate({
                  cardId: card.id,
                  retryMaterialize: card.intent === "create_workspace",
                  retryClone: card.intent === "create_repository",
                  retryDeleteDefinition: card.intent === "delete_workspace",
                  retryApply: card.intent === "update_workspace",
                })
              }
            >
              <RotateCcw size={13} />
              {card.intent === "create_workspace"
                ? "重试挂载到本机"
                : card.intent === "delete_workspace"
                  ? "重试删除定义记录"
                  : card.intent === "update_workspace"
                    ? "重试同步本机"
                    : "重试克隆到本机"}
            </button>
          </>
        ) : null}

        {card.status === "succeeded" && resultHref ? (
          <Link
            className={`chat-card-link${canManualResumeCheckpoint ? "" : " is-primary"}`}
            to={resultHref}
          >
            <span>{resultLabel}</span>
            <ArrowRight size={13} />
          </Link>
        ) : null}
      </footer>
    </article>
  );
}
