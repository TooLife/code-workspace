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
  createDefaultRepoEntry,
  fetchReleasePlanPreviewData,
  fetchSchedulePreviewData,
} from "./ChatCoreActionForms.tsx";
import { ChatTaskPlanCard } from "./ChatTaskPlanCard.tsx";
import { ChatUpdateActionForms, type EditableRepoEntry } from "./ChatUpdateActionForms.tsx";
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
  "archive_release",
  "send_notification",
  "manage_repository_group",
  "call_mcp_tool",
  "upsert_mcp_server",
  "system_upgrade",
]);

export type CheckpointResumeRequest = {
  threadId: string;
  cardId: string;
  mode: "auto" | "manual";
};

export function ChatActionCardView({
  card,
  onResumeCheckpoint,
  hasInterruptedCheckpoint,
  resumeBusy,
  siblingPendingSameThread,
}: {
  card: ChatActionCard;
  onResumeCheckpoint?: (req: CheckpointResumeRequest) => void;
  hasInterruptedCheckpoint?: boolean;
  resumeBusy?: boolean;
  siblingPendingSameThread?: boolean;
}) {
  if (card.intent === "task_plan") {
    return <ChatTaskPlanCard card={card} />;
  }
  return (
    <SingleActionCardView
      card={card}
      onResumeCheckpoint={onResumeCheckpoint}
      hasInterruptedCheckpoint={hasInterruptedCheckpoint}
      resumeBusy={resumeBusy}
      siblingPendingSameThread={siblingPendingSameThread}
    />
  );
}

function SingleActionCardView({
  card,
  onResumeCheckpoint,
  hasInterruptedCheckpoint,
  resumeBusy,
  siblingPendingSameThread,
}: {
  card: ChatActionCard;
  onResumeCheckpoint?: (req: CheckpointResumeRequest) => void;
  hasInterruptedCheckpoint?: boolean;
  resumeBusy?: boolean;
  siblingPendingSameThread?: boolean;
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
  const busy = execute.isPending || cancel.isPending || card.status === "executing";
  const resultHref = typeof card.result?.href === "string" ? card.result.href : "";
  const resultLabel = typeof card.result?.label === "string" ? card.result.label : "查看详情";
  const checkpointThreadId =
    typeof card.preview?.checkpoint_thread_id === "string"
      ? card.preview.checkpoint_thread_id.trim()
      : "";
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
    setPayload((current) => ({ ...current, release_date: nextDate, token: "" }));
    setPreviewError("");
    if (!reqId || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    try {
      const next = await fetchSchedulePreviewData(reqId, nextDate);
      if (seq !== previewSeqRef.current) return;
      setPayload((current) => ({ ...current, release_date: nextDate, token: next.token }));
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
  const upgradeNeedsRemoteSchemaAck =
    isSystemUpgrade && Boolean(preview.requires_remote_schema_ack);
  const upgradeActiveTasksTotal = isSystemUpgrade
    ? Number((preview.active_tasks as { total?: number } | undefined)?.total || 0)
    : 0;
  const reqDeleteMode = payload.mode === "permanent" ? "permanent" : "cancel";
  const wsMountedHere = Boolean(preview.mounted_here);
  const wsRequiresConfirmation =
    Boolean(preview.requires_confirmation) && deleteWarnings.length > 0;
  const isDangerousAction =
    (isDeleteRequirement && reqDeleteMode === "permanent") ||
    isDeleteWorkspace ||
    isReleaseMerge ||
    card.intent === "archive_release" ||
    isDeleteRepoGroup ||
    (card.intent === "open_workspace_tool" &&
      payload.run_mode === "managed" &&
      payload.permission_mode === "auto");
  const confirmDisabled =
    busy ||
    previewLoading ||
    Boolean(previewError) ||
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
    return retry ? "重试执行" : "确认执行";
  })();

  const mutationError =
    execute.error instanceof Error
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
          {STATUS_LABEL[card.status]}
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
          <p className="chat-card-meta">
            本机路径：<code>{card.result.path}</code>
          </p>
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
        {card.status === "pending" && autoResumeOnApprove ? (
          <p className="chat-card-meta">
            确认执行后将自动把结果回填至 Checkpointer 检查点并继续后续推理。
          </p>
        ) : null}
      </div>

      <footer className="chat-action-card-footer">
        {editable ? (
          <>
            <button type="button" disabled={busy} onClick={() => cancel.mutate(card.id)}>
              取消
            </button>
            <button
              type="button"
              className={isDangerousAction ? "danger" : "primary"}
              disabled={confirmDisabled}
              onClick={() =>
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
                )
              }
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
            className={card.status === "succeeded" ? "primary" : undefined}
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
          <Link className="chat-card-link" to={resultHref}>
            {resultLabel} <ArrowRight size={13} />
          </Link>
        ) : null}
      </footer>
    </article>
  );
}
