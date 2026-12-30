import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ListChecks,
  Loader2,
  MinusCircle,
  Play,
  RotateCcw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import {
  useAgentSkills,
  useCancelActionCard,
  useExecuteActionCard,
  type ChatActionCard,
  type SingleActionIntent,
  type TaskPlanItem,
  type TaskPlanItemStatus,
  type TaskPlanResultLink,
} from "../../api/chat.ts";
import { apiFetch } from "../../api/client.ts";
import { useRepositories } from "../../api/hooks.ts";
import { useTriggerRequirementPredevAnalysis } from "../../api/local.ts";
import type { Repository } from "../../api/types.ts";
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
import { ChatUpdateActionForms, type EditableRepoEntry } from "./ChatUpdateActionForms.tsx";
import { ChatWorkflowActionForms } from "./ChatWorkflowActionForms.tsx";

const TASK_STATUS_LABEL: Record<TaskPlanItemStatus, string> = {
  pending: "待执行",
  waiting_confirm: "待确认",
  running: "执行中",
  succeeded: "已完成",
  partial_failed: "部分失败",
  failed: "失败",
  skipped: "已跳过",
};

const INTENT_TAG_LABEL: Record<SingleActionIntent, string> = {
  create_requirement: "创建需求",
  create_workspace: "生成 Workspace",
  schedule_requirement: "需求关联版本",
  create_repository: "登记仓库",
  delete_requirement: "删除需求",
  delete_workspace: "删除 Workspace",
  update_requirement: "更新需求",
  update_workspace: "更新 Workspace",
  update_release: "更新版本",
  update_repository: "更新仓库",
  save_repo_summary: "保存摘要",
  save_push_plan: "保存推送计划",
  open_workspace_tool: "打开本地工具",
  dispatch_workers: "编排多子 Agent",
  archive_release: "归档版本",
  send_notification: "发送群通知",
  manage_repository_group: "管理仓库分组",
  call_mcp_tool: "调用 MCP 工具",
  upsert_mcp_server: "配置 MCP Server",
  system_upgrade: "系统升级",
  configure_user: "配置本机用户",
  create_handoff: "发起 Agent 交付",
  send_team_reminder: "公共群 @提醒",
  start_deploy_watch: "追踪构建部署",
  system_control: "系统控制",
};

const UPDATE_INTENTS = new Set<SingleActionIntent>([
  "update_requirement",
  "update_workspace",
  "update_release",
  "update_repository",
]);

const WORKFLOW_INTENTS = new Set<SingleActionIntent>([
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

function readTasks(card: ChatActionCard): TaskPlanItem[] {
  return Array.isArray(card.payload?.tasks) ? (card.payload.tasks as TaskPlanItem[]) : [];
}

function deriveAutoSlug(key: string): string {
  return (
    "requirement-" +
    (key
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/\.{2,}/g, "-")
      .replace(/^requirements?-/, "")
      .slice(0, 64) || "workspace")
  );
}

function titleAlreadyConveysIntent(title: string, intent: SingleActionIntent): boolean {
  const normalized = title.trim().toLowerCase();
  const label = INTENT_TAG_LABEL[intent].toLowerCase();
  if (normalized.includes(label)) return true;
  if (intent === "create_workspace" && normalized.includes("workspace")) return true;
  if (intent === "create_requirement" && normalized.includes("需求")) return true;
  if (
    intent === "schedule_requirement" &&
    (normalized.includes("排期") || normalized.includes("关联"))
  ) {
    return true;
  }
  if (intent === "create_repository" && normalized.includes("仓库")) return true;
  return false;
}

function selectPrimaryResultLink(links: TaskPlanResultLink[]): {
  primaryLink: TaskPlanResultLink | null;
  secondaryLinks: TaskPlanResultLink[];
} {
  if (links.length === 0) return { primaryLink: null, secondaryLinks: [] };
  const workspaceIdx = links.findIndex((item) => item.href.startsWith("/workspaces/"));
  const primaryIdx = workspaceIdx >= 0 ? workspaceIdx : links.length - 1;
  return {
    primaryLink: links[primaryIdx] ?? null,
    secondaryLinks: links.filter((_item, idx) => idx !== primaryIdx),
  };
}

function formatTaskSummary(task: TaskPlanItem, allRepos: Repository[]): string {
  const payload = task.payload || {};
  const preview = task.preview || {};
  const repos = Array.isArray(payload.repositories)
    ? (payload.repositories as EditableRepoEntry[])
    : [];
  const repoDigest = repos
    .map((entry) => {
      const alias =
        entry.alias ||
        allRepos.find((item) => item.id === entry.repository_id)?.alias ||
        entry.repository_id;
      const modeText = entry.mode === "checkout" ? "checkout" : "worktree";
      return entry.branch ? `${alias} (${entry.branch}, ${modeText})` : alias;
    })
    .join("、");

  if (task.intent === "create_requirement") {
    const key = String(payload.key || "").trim();
    const title = String(payload.title || "").trim();
    const includeKey = Boolean(key && !task.title.includes(key));
    return [includeKey ? key : "", title, repos.length ? `${repos.length} 个仓库` : ""]
      .filter(Boolean)
      .join(" · ");
  }
  if (task.intent === "create_workspace") {
    const kindText = payload.kind === "virtual" ? "虚拟登记" : "本机挂载";
    const slug = String(payload.slug || "").trim();
    const includeSlug = Boolean(slug && !task.title.includes(slug));
    return [kindText, includeSlug ? slug : "", repoDigest].filter(Boolean).join(" · ");
  }
  if (task.intent === "schedule_requirement") {
    const date = String(payload.release_date || "").trim();
    const doneKeys = Array.isArray(task.result?.completed_requirement_keys)
      ? (task.result.completed_requirement_keys as string[]).filter(Boolean)
      : [];
    const remainKeys = Array.isArray(task.result?.remaining_requirement_keys)
      ? (task.result.remaining_requirement_keys as string[]).filter(Boolean)
      : [];
    if (task.status === "partial_failed" && doneKeys.length > 0) {
      const progressText = remainKeys.length
        ? `已关联 ${doneKeys.join("、")}，待续 ${remainKeys.join("、")}`
        : `已关联 ${doneKeys.join("、")}`;
      return [date, progressText].filter(Boolean).join(" · ");
    }
    const previewSummary = String(preview.summary || "").trim();
    return [date, previewSummary].filter(Boolean).join(" · ");
  }
  if (task.intent === "create_repository") {
    const alias = String(payload.alias || "").trim();
    const cloneText = payload.clone_after_create ? "登记后克隆到本机" : "仅登记仓库";
    return [alias, cloneText].filter(Boolean).join(" · ");
  }
  if (task.intent === "delete_requirement") {
    return payload.mode === "permanent"
      ? "彻底删除（不可恢复）"
      : "取消需求（进入归档中心，可恢复）";
  }
  if (task.intent === "delete_workspace") {
    return payload.delete_definition ? "移除本机副本并删除共享定义" : "仅移除当前电脑本机副本";
  }
  return String(preview.summary || preview.plan_summary || "");
}

function resolveStatePatch<T>(prev: T, updater: SetStateAction<T>): T {
  return typeof updater === "function" ? (updater as (current: T) => T)(prev) : updater;
}

function defaultExpandedIds(
  tasks: TaskPlanItem[],
  cardStatus: ChatActionCard["status"],
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  const attention = tasks.filter(
    (item) =>
      item.status === "waiting_confirm" ||
      item.status === "failed" ||
      item.status === "partial_failed",
  );
  if (attention.length > 0) {
    for (const item of attention) map[item.id] = true;
    return map;
  }
  if (cardStatus === "pending" && tasks.length > 0) {
    map[tasks[0].id] = true;
  }
  return map;
}

function retryButtonLabel(task?: TaskPlanItem): string {
  if (!task) return "重试失败步骤并继续";
  if (task.status === "partial_failed") {
    if (task.intent === "schedule_requirement") return "继续关联剩余需求";
    if (task.intent === "create_workspace") return "重试挂载到本机并继续";
    if (task.intent === "create_repository") return "重试克隆到本机并继续";
    if (task.intent === "update_workspace") return "重试同步本机并继续";
    if (task.intent === "delete_workspace") return "重试删除定义并继续";
  }
  return "重试失败步骤并继续";
}

export function ChatTaskPlanCard({
  card,
  onResumeCheckpoint,
  hasInterruptedCheckpoint,
  resumeBusy,
  siblingPendingSameThread,
  onInspectSubAgent,
}: {
  card: ChatActionCard;
  onResumeCheckpoint?: (req: { threadId: string; cardId: string; mode: "auto" | "manual" }) => void;
  hasInterruptedCheckpoint?: boolean;
  resumeBusy?: boolean;
  siblingPendingSameThread?: boolean;
  onInspectSubAgent?: (target: SubAgentInspectTarget) => void;
}) {
  const execute = useExecuteActionCard();
  const cancel = useCancelActionCard();
  const repositories = useRepositories(100);
  const allRepos = repositories.data?.items ?? [];
  const triggerPredev = useTriggerRequirementPredevAnalysis();
  const skillsQuery = useAgentSkills();
  const canRunImpactAnalysis = (skillsQuery.data?.items ?? []).some(
    (item) => item.id === "impact-analysis",
  );
  const [predevStarted, setPredevStarted] = useState(false);
  const [predevError, setPredevError] = useState("");

  const [liveCard, setLiveCard] = useState<ChatActionCard>(card);
  const [tasks, setTasks] = useState<TaskPlanItem[]>(() => readTasks(card));
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    defaultExpandedIds(readTasks(card), card.status),
  );
  const [previewLoadingId, setPreviewLoadingId] = useState("");
  const [previewErrorById, setPreviewErrorById] = useState<Record<string, string>>({});
  const previewSeqRef = useRef<Record<string, number>>({});

  useEffect(() => {
    setLiveCard(card);
    const nextTasks = readTasks(card);
    setTasks(nextTasks);
    setExpanded((current) => {
      const next = { ...current };
      for (const task of nextTasks) {
        if (
          task.status === "waiting_confirm" ||
          task.status === "failed" ||
          task.status === "partial_failed"
        ) {
          next[task.id] = true;
        }
      }
      return next;
    });
  }, [card.id, card.updated_at, card.status]);

  // Live poll action card progress while backend/local client executes sequential steps
  const polling = execute.isPending || liveCard.status === "executing";
  useEffect(() => {
    if (!polling) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const snapshot = await apiFetch<ChatActionCard>(
          `/api/chats/actions/${encodeURIComponent(card.id)}`,
        );
        if (!active || !snapshot) return;
        setLiveCard(snapshot);
        setTasks(readTasks(snapshot));
      } catch {
        // ignore transient polling error
      }
    }, 800);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [polling, card.id]);

  const busy = execute.isPending || cancel.isPending || liveCard.status === "executing";
  const isCancelled = liveCard.status === "cancelled";
  const cardEditable =
    liveCard.status === "pending" ||
    liveCard.status === "failed" ||
    liveCard.status === "partial_failed";
  const summaryText = String(liveCard.payload?.summary || "");

  const enabledTasks = tasks.filter((item) => item.enabled !== false && item.status !== "skipped");
  const succeededCount = enabledTasks.filter((item) => item.status === "succeeded").length;
  const totalEnabled = enabledTasks.length;
  const progressPct = totalEnabled > 0 ? Math.round((succeededCount / totalEnabled) * 100) : 0;

  const pausedTask = isCancelled
    ? undefined
    : tasks.find((item) => item.status === "waiting_confirm");
  const failedTask = tasks.find(
    (item) => item.status === "partial_failed" || item.status === "failed",
  );
  const isPausedDanger = Boolean(
    pausedTask &&
    (pausedTask.requires_confirm ||
      (pausedTask.intent === "delete_requirement" && pausedTask.payload.mode === "permanent") ||
      pausedTask.intent === "delete_workspace" ||
      pausedTask.intent === "archive_release" ||
      (pausedTask.intent === "manage_repository_group" && pausedTask.payload.action === "delete") ||
      (pausedTask.intent === "update_release" && Boolean(pausedTask.preview?.merged))),
  );
  const pausedNeedsConfirmCheck = Boolean(
    pausedTask &&
    ((pausedTask.intent === "delete_workspace" &&
      Boolean(pausedTask.preview?.requires_confirmation) &&
      Array.isArray(pausedTask.preview?.warnings) &&
      (pausedTask.preview.warnings as unknown[]).length > 0 &&
      !Boolean(pausedTask.payload.discard_changes)) ||
      (pausedTask.intent === "send_notification" &&
        ((Boolean(pausedTask.preview?.stale) && !Boolean(pausedTask.payload.confirm_stale)) ||
          (Boolean(pausedTask.preview?.already_sent) &&
            !Boolean(pausedTask.payload.confirm_repeat))))),
  );

  const resultLinks: TaskPlanResultLink[] = (() => {
    const raw = Array.isArray(liveCard.result?.links)
      ? (liveCard.result.links as TaskPlanResultLink[])
      : [];
    if (raw.length > 0) return raw;
    const derived: TaskPlanResultLink[] = [];
    const seen = new Set<string>();
    for (const task of tasks) {
      const href = typeof task.result?.href === "string" ? task.result.href : "";
      const label = typeof task.result?.label === "string" ? task.result.label : "";
      if (href && !seen.has(href)) {
        seen.add(href);
        derived.push({ href, label: label || "查看详情", task_id: task.id });
      }
    }
    return derived;
  })();

  const stepIndexById = new Map(tasks.map((item, idx) => [item.id, idx + 1]));

  function syncDownstreamFromRequirement(
    list: TaskPlanItem[],
    sourceTask: TaskPlanItem,
    prevKey: string,
    prevTitle: string,
  ): TaskPlanItem[] {
    const refToken = `$task:${sourceTask.id}`;
    const nextKey = String(sourceTask.payload.key || "").trim();
    const nextTitle = String(sourceTask.payload.title || "").trim();

    return list.map((item) => {
      if (item.id === sourceTask.id || item.status === "succeeded") return item;
      const reqRef = String(item.payload.requirement_ref || "");
      if (reqRef !== refToken) return item;

      const nextPayload = { ...item.payload };
      const nextPreview = { ...item.preview };
      let nextTaskTitle = item.title;

      nextPayload.requirement_key = nextKey;
      nextPayload.requirement_title = nextTitle;
      nextPreview.requirement_key = nextKey;
      nextPreview.requirement_title = nextTitle;

      if (item.intent === "create_workspace") {
        const prevAutoSlug = String(nextPreview.auto_slug || "");
        const curSlug = String(nextPayload.slug || "");
        if (nextKey && prevKey !== nextKey && (!curSlug || curSlug === prevAutoSlug)) {
          const derived = deriveAutoSlug(nextKey);
          nextPayload.slug = derived;
          nextPreview.auto_slug = derived;
          const kind = nextPayload.kind === "virtual" ? "virtual" : "local";
          nextTaskTitle = `${kind === "local" ? "生成本地 Workspace 并挂载" : "创建虚拟 Workspace"}：${derived}`;
          if (
            kind === "local" &&
            typeof nextPreview.local_root === "string" &&
            nextPreview.local_root
          ) {
            nextPreview.target_path = `${nextPreview.local_root}/cw-${derived}`;
          }
        }
        const curDesc = String(nextPayload.description || "");
        if (!curDesc || curDesc === prevTitle) {
          nextPayload.description = nextTitle;
        }
      } else if (item.intent === "schedule_requirement") {
        const date = String(nextPayload.release_date || "").trim();
        if (nextKey && date) {
          nextTaskTitle = `排期 ${nextKey} → ${date}`;
        }
      }

      return {
        ...item,
        title: nextTaskTitle,
        payload: nextPayload,
        preview: nextPreview,
      };
    });
  }

  function updateTask(
    taskId: string,
    updater: (task: TaskPlanItem) => TaskPlanItem,
    syncFromRequirement = false,
  ) {
    setTasks((current) => {
      const target = current.find((item) => item.id === taskId);
      if (!target) return current;
      const prevKey = String(target.payload.key || "").trim();
      const prevTitle = String(target.payload.title || "").trim();
      const updatedTarget = updater(target);
      const nextList = current.map((item) => (item.id === taskId ? updatedTarget : item));
      if (syncFromRequirement && updatedTarget.intent === "create_requirement") {
        return syncDownstreamFromRequirement(nextList, updatedTarget, prevKey, prevTitle);
      }
      return nextList;
    });
  }

  function setTaskPayload(
    taskId: string,
    updater: SetStateAction<Record<string, unknown>>,
    syncFromRequirement = false,
  ) {
    updateTask(
      taskId,
      (task) => ({
        ...task,
        payload: resolveStatePatch(task.payload, updater),
      }),
      syncFromRequirement,
    );
  }

  function setTaskPreview(taskId: string, updater: SetStateAction<Record<string, unknown>>) {
    updateTask(taskId, (task) => ({
      ...task,
      preview: resolveStatePatch(task.preview, updater),
    }));
  }

  async function refreshTaskSchedulePreview(task: TaskPlanItem, nextDate: string) {
    const reqId = String(task.payload.requirement_id || "").trim();
    const seq = (previewSeqRef.current[task.id] ?? 0) + 1;
    previewSeqRef.current[task.id] = seq;
    setTaskPayload(task.id, (prev) => {
      const { expected_release_id: _ignored, ...rest } = prev;
      return { ...rest, release_date: nextDate, token: "" };
    });
    setPreviewErrorById((prev) => ({ ...prev, [task.id]: "" }));
    if (!reqId || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      if (previewLoadingId === task.id) setPreviewLoadingId("");
      return;
    }
    setPreviewLoadingId(task.id);
    try {
      const next = await fetchSchedulePreviewData(reqId, nextDate);
      if (previewSeqRef.current[task.id] !== seq) return;
      const hasExpected = Object.prototype.hasOwnProperty.call(next, "expected_release_id");
      setTaskPayload(task.id, (prev) => ({
        ...prev,
        release_date: nextDate,
        token: next.token,
        ...(hasExpected ? { expected_release_id: next.expected_release_id ?? null } : {}),
      }));
      setTaskPreview(task.id, (prev) => ({
        ...prev,
        summary: next.summary,
        changes: next.changes,
      }));
    } catch (failure) {
      if (previewSeqRef.current[task.id] !== seq) return;
      setPreviewErrorById((prev) => ({
        ...prev,
        [task.id]: failure instanceof Error ? failure.message : "预览版本号失败",
      }));
    } finally {
      if (previewSeqRef.current[task.id] === seq) setPreviewLoadingId("");
    }
  }

  async function refreshTaskReleasePlanPreview(task: TaskPlanItem, nextDate: string) {
    const releaseId = String(task.payload.release_id || "").trim();
    const seq = (previewSeqRef.current[task.id] ?? 0) + 1;
    previewSeqRef.current[task.id] = seq;
    setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: "" }));
    setPreviewErrorById((prev) => ({ ...prev, [task.id]: "" }));
    if (!releaseId || (nextDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDate))) {
      if (previewLoadingId === task.id) setPreviewLoadingId("");
      return;
    }
    setPreviewLoadingId(task.id);
    try {
      const next = await fetchReleasePlanPreviewData(releaseId, nextDate);
      if (previewSeqRef.current[task.id] !== seq) return;
      setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: next.token }));
      setTaskPreview(task.id, (prev) => ({
        ...prev,
        summary: next.summary,
        merged: Boolean(next.merged),
        target_name: next.name || "",
        rename_changes: next.changes || [],
      }));
    } catch (failure) {
      if (previewSeqRef.current[task.id] !== seq) return;
      setPreviewErrorById((prev) => ({
        ...prev,
        [task.id]: failure instanceof Error ? failure.message : "预览版本计划失败",
      }));
    } finally {
      if (previewSeqRef.current[task.id] === seq) setPreviewLoadingId("");
    }
  }

  const checkpointThreadId =
    typeof liveCard.preview?.checkpoint_thread_id === "string"
      ? liveCard.preview.checkpoint_thread_id.trim()
      : "";
  const autoResumeOnApprove = Boolean(
    checkpointThreadId && liveCard.preview?.auto_resume_on_approve !== false,
  );
  const canManualResumeCheckpoint = Boolean(
    checkpointThreadId &&
    hasInterruptedCheckpoint &&
    onResumeCheckpoint &&
    !siblingPendingSameThread &&
    (liveCard.status === "succeeded" ||
      liveCard.status === "partial_failed" ||
      liveCard.status === "failed" ||
      liveCard.status === "cancelled"),
  );

  function runExecute(extra?: { confirmedTaskId?: string; retryTaskId?: string }) {
    execute.mutate(
      {
        cardId: card.id,
        payload: {
          ...liveCard.payload,
          summary: summaryText,
          tasks,
        },
        ...extra,
      },
      {
        onSuccess: (updated) => {
          setLiveCard(updated);
          setTasks(readTasks(updated));
          if (
            updated.status === "succeeded" &&
            autoResumeOnApprove &&
            onResumeCheckpoint &&
            !siblingPendingSameThread
          ) {
            onResumeCheckpoint({ threadId: checkpointThreadId, cardId: updated.id, mode: "auto" });
          }
        },
      },
    );
  }

  function handleCancelPlan() {
    cancel.mutate(card.id, {
      onSuccess: (updated) => {
        setLiveCard(updated);
        if (autoResumeOnApprove && onResumeCheckpoint && !siblingPendingSameThread) {
          onResumeCheckpoint({ threadId: checkpointThreadId, cardId: updated.id, mode: "auto" });
        }
      },
    });
  }

  const headerStatus = (() => {
    if (polling) {
      return { cls: "is-executing", text: `执行中 · ${succeededCount}/${totalEnabled}` };
    }
    if (isCancelled) return { cls: "is-cancelled", text: "已取消" };
    if (pausedTask) return { cls: "is-waiting", text: "待确认步骤" };
    if (liveCard.status === "succeeded") {
      return { cls: "is-succeeded", text: `已完成 · ${succeededCount}/${totalEnabled}` };
    }
    if (liveCard.status === "partial_failed") {
      return { cls: "is-partial_failed", text: `部分完成 · ${succeededCount}/${totalEnabled}` };
    }
    if (liveCard.status === "failed") return { cls: "is-failed", text: "执行失败" };
    return { cls: "is-pending", text: `待执行 · 共 ${totalEnabled} 步` };
  })();

  function renderTaskEditor(task: TaskPlanItem) {
    const taskEditable =
      cardEditable &&
      task.enabled !== false &&
      task.status !== "succeeded" &&
      task.status !== "running" &&
      task.status !== "skipped";
    const taskPayload = task.payload || {};
    const taskPreview = task.preview || {};
    const repoEntries: EditableRepoEntry[] = Array.isArray(taskPayload.repositories)
      ? (taskPayload.repositories as EditableRepoEntry[])
      : [];

    const updateRepoEntry = (index: number, patch: Partial<EditableRepoEntry>) => {
      const next = repoEntries.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
      setTaskPayload(task.id, (prev) => ({ ...prev, repositories: next }));
    };

    const removeRepoEntry = (index: number) => {
      setTaskPayload(task.id, (prev) => ({
        ...prev,
        repositories: repoEntries.filter((_item, idx) => idx !== index),
      }));
    };

    const addRepoEntry = (repositoryId: string) => {
      const repo = allRepos.find((item) => item.id === repositoryId);
      if (!repo || repoEntries.some((item) => item.repository_id === repo.id)) return;
      setTaskPayload(task.id, (prev) => ({
        ...prev,
        repositories: [...repoEntries, createDefaultRepoEntry(repo)],
      }));
    };

    if (Boolean(taskPreview.deferred_preview) && task.intent !== "archive_release") {
      return (
        <div className="chat-card-form">
          <p className="chat-card-meta">
            {String(
              taskPreview.summary ||
                "待前置步骤完成后，系统将自动代入上游结果并编译实时参数与预览。",
            )}
          </p>
        </div>
      );
    }

    if (UPDATE_INTENTS.has(task.intent)) {
      return (
        <ChatUpdateActionForms
          intent={task.intent}
          payload={taskPayload}
          preview={taskPreview}
          setPayload={(updater) => setTaskPayload(task.id, updater)}
          setPreview={(updater) => setTaskPreview(task.id, updater)}
          editable={taskEditable}
          busy={busy}
          allRepos={allRepos}
          repoEntries={repoEntries}
          addRepoEntry={addRepoEntry}
          updateRepoEntry={updateRepoEntry}
          removeRepoEntry={removeRepoEntry}
          previewLoading={previewLoadingId === task.id}
          previewError={previewErrorById[task.id] || ""}
          refreshReleasePlanPreview={(nextDate) => refreshTaskReleasePlanPreview(task, nextDate)}
        />
      );
    }

    if (WORKFLOW_INTENTS.has(task.intent)) {
      return (
        <ChatWorkflowActionForms
          intent={task.intent}
          payload={taskPayload}
          preview={taskPreview}
          editable={taskEditable}
          busy={busy}
          setPayload={(updater) => setTaskPayload(task.id, updater)}
        />
      );
    }

    const refStr = String(taskPayload.requirement_ref || "");
    const refId = refStr.startsWith("$task:") ? refStr.slice(6) : "";
    const refStepNo = refId ? stepIndexById.get(refId) : undefined;

    return (
      <ChatCoreActionForms
        intent={task.intent}
        payload={taskPayload}
        preview={taskPreview}
        editable={taskEditable}
        busy={busy}
        allRepos={allRepos}
        repoEntries={repoEntries}
        setPayload={(updater) => setTaskPayload(task.id, updater)}
        onRequirementIdentityChange={(field, value) =>
          setTaskPayload(task.id, (c) => ({ ...c, [field]: value }), true)
        }
        addRepoEntry={addRepoEntry}
        updateRepoEntry={updateRepoEntry}
        removeRepoEntry={removeRepoEntry}
        previewLoading={previewLoadingId === task.id}
        previewError={previewErrorById[task.id] || ""}
        refreshSchedulePreview={(nextDate) => refreshTaskSchedulePreview(task, nextDate)}
        inTaskPlan
        refStepNo={refStepNo}
        resolvedPath={typeof task.result?.path === "string" ? task.result.path : ""}
        completedRequirementIds={
          Array.isArray(task.result?.completed_requirement_ids)
            ? (task.result.completed_requirement_ids as string[])
            : undefined
        }
      />
    );
  }

  const mutationError =
    execute.error instanceof Error
      ? execute.error.message
      : cancel.error instanceof Error
        ? cancel.error.message
        : "";
  const planLevelError =
    (liveCard.error_message && !tasks.some((item) => item.error_message === liveCard.error_message)
      ? liveCard.error_message
      : "") || mutationError;
  const pausedPreviewError = pausedTask ? previewErrorById[pausedTask.id] || "" : "";
  const createdReqTask =
    liveCard.status === "succeeded"
      ? tasks.find((t) => t.intent === "create_requirement" && t.status === "succeeded")
      : undefined;
  const createdReqId =
    typeof createdReqTask?.result?.id === "string" ? createdReqTask.result.id : "";
  const createdReqKey =
    typeof createdReqTask?.result?.key === "string" ? createdReqTask.result.key : "";
  const createdWsRepos = tasks
    .filter((t) => t.intent === "create_workspace" && t.status === "succeeded")
    .flatMap((t) => (Array.isArray(t.payload.repositories) ? t.payload.repositories : []))
    .map((entry) =>
      entry && typeof entry === "object" ? String((entry as { alias?: string }).alias || "") : "",
    )
    .filter(Boolean);

  async function handleStartPredevAnalysis() {
    if (!createdReqId || triggerPredev.isPending) return;
    setPredevError("");
    try {
      await triggerPredev.mutateAsync({
        requirementId: createdReqId,
        ...(createdWsRepos.length ? { repositories: createdWsRepos } : {}),
      });
      setPredevStarted(true);
    } catch (failure) {
      setPredevError(failure instanceof Error ? failure.message : "启动前置分析失败");
    }
  }

  const isCompactReceipt = liveCard.status === "succeeded" && !polling;
  const showProgressBar =
    polling || (succeededCount > 0 && liveCard.status !== "succeeded" && !isCancelled);
  const { primaryLink, secondaryLinks } = selectPrimaryResultLink(resultLinks);
  const hasSecondaryFooterItems =
    secondaryLinks.length > 0 ||
    Boolean(createdReqId && (predevStarted || canRunImpactAnalysis)) ||
    Boolean(predevError);

  return (
    <article
      className={`chat-action-card chat-task-plan-card is-${liveCard.status}${pausedTask ? " is-paused" : ""}${isCompactReceipt ? " is-compact-receipt" : ""}`}
      aria-label={`任务执行计划：${liveCard.title}`}
    >
      <header className="chat-action-card-header">
        <div className="chat-action-card-title">
          <ListChecks size={15} />
          <strong>{liveCard.title}</strong>
        </div>
        <span className={`chat-action-status ${headerStatus.cls}`}>
          {polling ? <Loader2 size={12} className="chat-step-spin" /> : null}
          {!polling && pausedTask ? <AlertTriangle size={12} /> : null}
          {!polling && !pausedTask && liveCard.status === "succeeded" ? (
            <CheckCircle2 size={12} />
          ) : null}
          {!polling && (liveCard.status === "failed" || liveCard.status === "partial_failed") ? (
            <AlertCircle size={12} />
          ) : null}
          {!polling && isCancelled ? <XCircle size={12} /> : null}
          {headerStatus.text}
        </span>
      </header>

      <div className="chat-action-card-body">
        {summaryText && !isCompactReceipt ? (
          <p className="chat-task-plan-summary">{summaryText}</p>
        ) : null}

        {showProgressBar ? (
          <div
            className="chat-task-progress-row"
            aria-label={`进度 ${succeededCount}/${totalEnabled}`}
          >
            <div className="chat-task-progress-track">
              <div className="chat-task-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <span className="chat-task-progress-text">
              {succeededCount}/{totalEnabled}
            </span>
          </div>
        ) : null}

        <ol className="chat-task-plan-list">
          {tasks.map((task, idx) => {
            const isOpen = Boolean(expanded[task.id]);
            const isEnabled = task.enabled !== false && task.status !== "skipped";
            const canToggleEnable =
              cardEditable &&
              !busy &&
              task.status !== "succeeded" &&
              task.status !== "partial_failed" &&
              task.status !== "running" &&
              !pausedTask;
            const depLabels = (task.depends_on || [])
              .map((depId) => stepIndexById.get(depId))
              .filter((num): num is number => typeof num === "number");
            const showDepTag =
              depLabels.length > 0 &&
              !isCompactReceipt &&
              task.status !== "succeeded" &&
              task.status !== "skipped";
            const skippedUpstream = (task.depends_on || []).some(
              (depId) => tasks.find((t) => t.id === depId)?.enabled === false,
            );
            const taskHref = typeof task.result?.href === "string" ? task.result.href : "";
            const taskLinkLabel =
              typeof task.result?.label === "string" ? task.result.label : "查看详情";
            const taskLocalPath = typeof task.result?.path === "string" ? task.result.path : "";
            const showInlineStepLink = Boolean(taskHref && !isCompactReceipt);
            const needsPauseBadge =
              task.status === "pending" &&
              (task.requires_confirm ||
                (task.intent === "schedule_requirement" &&
                  !String(task.payload.token || "").trim()));
            const showStepStatusPill =
              task.status === "running" ||
              task.status === "waiting_confirm" ||
              task.status === "failed" ||
              task.status === "partial_failed" ||
              task.status === "skipped";
            const showIntentChip = !titleAlreadyConveysIntent(task.title, task.intent);
            const taskSummaryText =
              skippedUpstream && isEnabled
                ? "前置步骤已取消勾选，执行时将自动跳过"
                : formatTaskSummary(task, allRepos);

            return (
              <li
                key={task.id}
                className={`chat-task-item is-${task.status}${!isEnabled ? " is-disabled" : ""}${isOpen ? " is-expanded" : ""}`}
              >
                <div className="chat-task-item-row">
                  <div className="chat-task-rail">
                    {canToggleEnable ? (
                      <input
                        type="checkbox"
                        className="chat-task-enable-check"
                        aria-label={`启用步骤 ${idx + 1}：${task.title}`}
                        checked={task.enabled !== false}
                        onChange={(event) =>
                          updateTask(task.id, (prev) => ({
                            ...prev,
                            enabled: event.target.checked,
                          }))
                        }
                      />
                    ) : null}

                    <span className={`chat-task-glyph is-${task.status}`} aria-hidden="true">
                      {task.status === "running" ? (
                        <Loader2 size={13} className="chat-step-spin" />
                      ) : task.status === "succeeded" ? (
                        <CheckCircle2 size={13} />
                      ) : task.status === "waiting_confirm" ? (
                        <AlertTriangle size={13} />
                      ) : task.status === "failed" || task.status === "partial_failed" ? (
                        <AlertCircle size={13} />
                      ) : task.status === "skipped" ? (
                        <MinusCircle size={13} />
                      ) : (
                        <span className="chat-task-index">{idx + 1}</span>
                      )}
                    </span>
                  </div>

                  <div className="chat-task-content">
                    <button
                      type="button"
                      className="chat-task-item-toggle"
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpanded((current) => ({ ...current, [task.id]: !current[task.id] }))
                      }
                    >
                      <div className="chat-task-item-main">
                        <div className="chat-task-item-title-row">
                          {showIntentChip ? (
                            <span className="chat-task-intent-chip">
                              <ActionIntentIcon intent={task.intent} size={12} />
                              {INTENT_TAG_LABEL[task.intent]}
                            </span>
                          ) : (
                            <span className="chat-task-intent-icon" aria-hidden="true">
                              <ActionIntentIcon intent={task.intent} size={13} />
                            </span>
                          )}
                          <strong className="chat-task-item-title">{task.title}</strong>
                          {showDepTag ? (
                            <span className="chat-task-dep-tag">
                              依赖步骤 {depLabels.join("、")}
                            </span>
                          ) : null}
                          {needsPauseBadge ? (
                            <span className="chat-task-gate-tag">执行到此步暂停确认</span>
                          ) : null}
                        </div>
                        {taskSummaryText ? (
                          <p className="chat-task-item-sub">{taskSummaryText}</p>
                        ) : null}
                      </div>
                      {showStepStatusPill ? (
                        <span className={`chat-task-status-pill is-${task.status}`}>
                          {TASK_STATUS_LABEL[task.status]}
                        </span>
                      ) : null}
                      <span className="chat-task-chevron" aria-hidden="true">
                        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </span>
                    </button>

                    {task.error_message ? (
                      <p className="chat-card-error chat-task-item-error" role="alert">
                        {task.error_message}
                      </p>
                    ) : null}

                    {taskLocalPath || showInlineStepLink ? (
                      <div className="chat-task-item-outcome">
                        {taskLocalPath ? <CopyablePathChip path={taskLocalPath} /> : null}
                        {showInlineStepLink ? (
                          <Link className="chat-card-link" to={taskHref}>
                            {taskLinkLabel} <ArrowRight size={13} />
                          </Link>
                        ) : null}
                      </div>
                    ) : null}

                    {task.status === "succeeded" &&
                    task.intent === "dispatch_workers" &&
                    typeof task.result?.batch_id === "string" &&
                    task.result.batch_id ? (
                      <ChatOrchestrationLiveView
                        batchId={task.result.batch_id}
                        workspaceId={String(
                          task.result.workspace_id || task.payload.workspace_id || "",
                        )}
                        onInspectSubAgent={onInspectSubAgent}
                      />
                    ) : null}

                    {isOpen ? (
                      <div className="chat-task-item-editor">{renderTaskEditor(task)}</div>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>

        {planLevelError ? (
          <p className="chat-card-error" role="alert">
            {planLevelError}
          </p>
        ) : null}
      </div>

      <footer
        className={`chat-action-card-footer${isCompactReceipt && hasSecondaryFooterItems ? " is-split" : ""}`}
      >
        {pausedTask ? (
          <>
            <button type="button" disabled={busy} onClick={handleCancelPlan}>
              取消剩余任务
            </button>
            <button
              type="button"
              className={isPausedDanger ? "danger" : "primary"}
              disabled={
                busy ||
                pausedNeedsConfirmCheck ||
                Boolean(previewLoadingId) ||
                Boolean(pausedPreviewError)
              }
              onClick={() => runExecute({ confirmedTaskId: pausedTask.id })}
            >
              <Play size={13} />
              {busy ? "执行中…" : "确认并继续执行"}
            </button>
          </>
        ) : liveCard.status === "partial_failed" || liveCard.status === "failed" ? (
          <>
            <button type="button" disabled={busy} onClick={handleCancelPlan}>
              取消
            </button>
            {canManualResumeCheckpoint ? (
              <button
                type="button"
                disabled={busy || Boolean(resumeBusy)}
                onClick={() =>
                  onResumeCheckpoint?.({
                    threadId: checkpointThreadId,
                    cardId: liveCard.id,
                    mode: "manual",
                  })
                }
              >
                <Sparkles size={13} />
                {resumeBusy ? "重规划中…" : "交给 Agent 重规划"}
              </button>
            ) : null}
            <button
              type="button"
              className="primary"
              disabled={busy || Boolean(previewLoadingId)}
              onClick={() => runExecute({ retryTaskId: failedTask?.id })}
            >
              <RotateCcw size={13} />
              {busy ? "重试中…" : retryButtonLabel(failedTask)}
            </button>
          </>
        ) : liveCard.status === "pending" ? (
          <>
            <button type="button" disabled={busy} onClick={handleCancelPlan}>
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || totalEnabled === 0 || Boolean(previewLoadingId)}
              onClick={() => runExecute()}
            >
              <Play size={13} />
              {busy ? "执行中…" : `确认并执行全部（${totalEnabled} 步）`}
            </button>
          </>
        ) : null}

        {liveCard.status === "succeeded" &&
        (primaryLink || hasSecondaryFooterItems || canManualResumeCheckpoint) ? (
          <div className="chat-task-footer-bar">
            {hasSecondaryFooterItems || canManualResumeCheckpoint ? (
              <div className="chat-task-footer-links">
                {canManualResumeCheckpoint ? (
                  <button
                    type="button"
                    className="chat-task-predev-btn"
                    disabled={busy || Boolean(resumeBusy)}
                    onClick={() =>
                      onResumeCheckpoint?.({
                        threadId: checkpointThreadId,
                        cardId: liveCard.id,
                        mode: "manual",
                      })
                    }
                  >
                    <Sparkles size={13} />
                    <span>{resumeBusy ? "继续推理中…" : "继续动态编排"}</span>
                  </button>
                ) : null}
                {secondaryLinks.map((item) => (
                  <Link key={item.href} className="chat-card-link" to={item.href}>
                    {item.label} <ArrowRight size={13} />
                  </Link>
                ))}
                {createdReqId && (predevStarted || canRunImpactAnalysis) ? (
                  predevStarted ? (
                    <Link
                      className="chat-card-link chat-task-predev-done"
                      to={`/requirements/${createdReqId}`}
                    >
                      <Sparkles size={13} />
                      <span>前置分析已后台启动，前往 {createdReqKey || "需求详情"} 查看进度</span>
                    </Link>
                  ) : (
                    <button
                      type="button"
                      className="chat-task-predev-btn"
                      disabled={triggerPredev.isPending}
                      onClick={() => void handleStartPredevAnalysis()}
                    >
                      {triggerPredev.isPending ? (
                        <Loader2 size={13} className="chat-step-spin" />
                      ) : (
                        <Sparkles size={13} />
                      )}
                      <span>
                        {triggerPredev.isPending
                          ? "正在启动前置分析…"
                          : createdWsRepos.length
                            ? `一键前置分析（锚定 ${createdWsRepos.length} 仓）`
                            : "一键运行前置分析"}
                      </span>
                    </button>
                  )
                ) : null}
                {predevError ? (
                  <span className="chat-card-error" role="alert">
                    {predevError}
                  </span>
                ) : null}
              </div>
            ) : null}
            {primaryLink ? (
              <Link className="chat-card-link is-primary" to={primaryLink.href}>
                <span>{primaryLink.label}</span>
                <ArrowRight size={13} />
              </Link>
            ) : null}
          </div>
        ) : null}
      </footer>
    </article>
  );
}
