import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FolderGit2,
  GitBranchPlus,
  ListChecks,
  Loader2,
  MinusCircle,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useState, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import {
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
import type { Repository } from "../../api/types.ts";
import { ChatUpdateActionForms, type EditableRepoEntry } from "./ChatUpdateActionForms.tsx";

type ScheduleChange = {
  release_date?: string | null;
  from_name?: string | null;
  to_name?: string | null;
  action?: string;
};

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
  schedule_requirement: "需求排期",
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
  archive_release: "归档版本",
  send_notification: "发送群通知",
  manage_repository_group: "管理仓库分组",
};

function TaskIntentIcon({ intent }: { intent: SingleActionIntent }) {
  if (intent === "create_requirement") return <FilePlus2 size={14} />;
  if (intent === "create_workspace") return <FolderGit2 size={14} />;
  if (intent === "schedule_requirement") return <Calendar size={14} />;
  if (intent === "delete_requirement" || intent === "delete_workspace") return <Trash2 size={14} />;
  if (
    intent === "update_requirement" ||
    intent === "update_workspace" ||
    intent === "update_release" ||
    intent === "update_repository"
  ) {
    return <Pencil size={14} />;
  }
  return <GitBranchPlus size={14} />;
}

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
    return [key, title, repos.length ? `${repos.length} 个仓库` : ""].filter(Boolean).join(" · ");
  }
  if (task.intent === "create_workspace") {
    const kindText = payload.kind === "virtual" ? "仅虚拟登记" : "本机目录并挂载";
    const slug = String(payload.slug || "").trim();
    return [kindText, slug, repoDigest].filter(Boolean).join(" · ");
  }
  if (task.intent === "schedule_requirement") {
    const date = String(payload.release_date || "").trim();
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
  return String(preview.summary || "");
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
    if (task.intent === "create_workspace") return "重试挂载到本机并继续";
    if (task.intent === "create_repository") return "重试克隆到本机并继续";
    if (task.intent === "update_workspace") return "重试同步本机并继续";
    if (task.intent === "delete_workspace") return "重试删除定义并继续";
  }
  return "重试失败步骤并继续";
}

export function ChatTaskPlanCard({ card }: { card: ChatActionCard }) {
  const execute = useExecuteActionCard();
  const cancel = useCancelActionCard();
  const repositories = useRepositories(100);
  const allRepos = repositories.data?.items ?? [];

  const [liveCard, setLiveCard] = useState<ChatActionCard>(card);
  const [tasks, setTasks] = useState<TaskPlanItem[]>(() => readTasks(card));
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    defaultExpandedIds(readTasks(card), card.status),
  );
  const [previewLoadingId, setPreviewLoadingId] = useState("");
  const [previewErrorById, setPreviewErrorById] = useState<Record<string, string>>({});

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
  const cardEditable =
    liveCard.status === "pending" ||
    liveCard.status === "failed" ||
    liveCard.status === "partial_failed";
  const summaryText = String(liveCard.payload?.summary || "");

  const enabledTasks = tasks.filter((item) => item.enabled !== false && item.status !== "skipped");
  const succeededCount = enabledTasks.filter((item) => item.status === "succeeded").length;
  const totalEnabled = enabledTasks.length;
  const progressPct = totalEnabled > 0 ? Math.round((succeededCount / totalEnabled) * 100) : 0;

  const pausedTask = tasks.find((item) => item.status === "waiting_confirm");
  const failedTask = tasks.find(
    (item) => item.status === "partial_failed" || item.status === "failed",
  );
  const isPausedDanger = Boolean(
    pausedTask &&
    (pausedTask.requires_confirm ||
      (pausedTask.intent === "delete_requirement" && pausedTask.payload.mode === "permanent") ||
      pausedTask.intent === "delete_workspace" ||
      (pausedTask.intent === "update_release" && Boolean(pausedTask.preview?.merged))),
  );
  const pausedNeedsDiscardCheck = Boolean(
    pausedTask &&
    pausedTask.intent === "delete_workspace" &&
    Boolean(pausedTask.preview?.requires_confirmation) &&
    Array.isArray(pausedTask.preview?.warnings) &&
    (pausedTask.preview.warnings as unknown[]).length > 0 &&
    !Boolean(pausedTask.payload.discard_changes),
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

      if (reqRef === refToken) {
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
    setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: "" }));
    setPreviewErrorById((prev) => ({ ...prev, [task.id]: "" }));
    if (!reqId || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) return;
    setPreviewLoadingId(task.id);
    try {
      const next = await apiFetch<{ summary: string; token: string; changes: ScheduleChange[] }>(
        `/api/requirements/${encodeURIComponent(reqId)}/schedule-preview?release_date=${encodeURIComponent(nextDate)}`,
      );
      setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: next.token }));
      setTaskPreview(task.id, (prev) => ({
        ...prev,
        summary: next.summary,
        changes: next.changes,
      }));
    } catch (failure) {
      setPreviewErrorById((prev) => ({
        ...prev,
        [task.id]: failure instanceof Error ? failure.message : "预览版本号失败",
      }));
    } finally {
      setPreviewLoadingId("");
    }
  }

  async function refreshTaskReleasePlanPreview(task: TaskPlanItem, nextDate: string) {
    const releaseId = String(task.payload.release_id || "").trim();
    setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: "" }));
    setPreviewErrorById((prev) => ({ ...prev, [task.id]: "" }));
    if (!releaseId || (nextDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDate))) return;
    setPreviewLoadingId(task.id);
    try {
      const url =
        `/api/releases/${encodeURIComponent(releaseId)}/plan-preview?operation=edit` +
        (nextDate ? `&release_date=${encodeURIComponent(nextDate)}` : "");
      const next = await apiFetch<{
        summary: string;
        token: string;
        merged: boolean;
        name: string;
        changes: ScheduleChange[];
      }>(url);
      setTaskPayload(task.id, (prev) => ({ ...prev, release_date: nextDate, token: next.token }));
      setTaskPreview(task.id, (prev) => ({
        ...prev,
        summary: next.summary,
        merged: Boolean(next.merged),
        target_name: next.name || "",
        rename_changes: next.changes || [],
      }));
    } catch (failure) {
      setPreviewErrorById((prev) => ({
        ...prev,
        [task.id]: failure instanceof Error ? failure.message : "预览版本计划失败",
      }));
    } finally {
      setPreviewLoadingId("");
    }
  }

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
        },
      },
    );
  }

  const headerStatus = (() => {
    if (polling)
      return { cls: "is-executing", text: `执行中（${succeededCount}/${totalEnabled}）` };
    if (pausedTask) return { cls: "is-waiting", text: "待确认步骤" };
    if (liveCard.status === "succeeded") {
      return { cls: "is-succeeded", text: `已完成（${succeededCount}/${totalEnabled}）` };
    }
    if (liveCard.status === "partial_failed") {
      return { cls: "is-partial_failed", text: `部分完成（${succeededCount}/${totalEnabled}）` };
    }
    if (liveCard.status === "failed") return { cls: "is-failed", text: "执行失败" };
    if (liveCard.status === "cancelled") return { cls: "is-cancelled", text: "已取消" };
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

    const updateRepoEntry = (
      index: number,
      patch: Partial<EditableRepoEntry>,
      markCustomized = false,
      syncReq = false,
    ) => {
      const next = repoEntries.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
      setTaskPayload(
        task.id,
        (prev) => ({
          ...prev,
          repositories: next,
          ...(markCustomized ? { repos_customized: true } : {}),
        }),
        syncReq,
      );
    };

    const removeRepoEntry = (index: number, markCustomized = false, syncReq = false) => {
      setTaskPayload(
        task.id,
        (prev) => ({
          ...prev,
          repositories: repoEntries.filter((_item, idx) => idx !== index),
          ...(markCustomized ? { repos_customized: true } : {}),
        }),
        syncReq,
      );
    };

    const addRepoEntry = (repositoryId: string, markCustomized = false, syncReq = false) => {
      const repo = allRepos.find((item) => item.id === repositoryId);
      if (!repo || repoEntries.some((item) => item.repository_id === repo.id)) return;
      setTaskPayload(
        task.id,
        (prev) => ({
          ...prev,
          repositories: [
            ...repoEntries,
            {
              repository_id: repo.id,
              alias: repo.alias,
              branch: "",
              from_ref: repo.commit_compare_branch || "",
              mode: "worktree" as const,
              subpath: repo.subpath || "",
              branch_action: "existing" as const,
            },
          ],
          ...(markCustomized ? { repos_customized: true } : {}),
        }),
        syncReq,
      );
    };

    if (task.intent === "create_requirement") {
      return (
        <div className="chat-card-form">
          <div className="chat-card-grid">
            <label>
              需求编号
              <input
                value={String(taskPayload.key || "")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, key: event.target.value }), true)
                }
              />
            </label>
            <label>
              需求标题
              <input
                value={String(taskPayload.title || "")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, title: event.target.value }), true)
                }
              />
            </label>
          </div>
          <label>
            需求内容（Markdown）
            <textarea
              rows={2}
              value={String(taskPayload.content_md || "")}
              disabled={!taskEditable || busy}
              onChange={(event) =>
                setTaskPayload(task.id, (c) => ({ ...c, content_md: event.target.value }))
              }
            />
          </label>
          <label>
            验收项（每行一条）
            <textarea
              rows={2}
              value={
                Array.isArray(taskPayload.acceptance_items)
                  ? (taskPayload.acceptance_items as string[]).join("\n")
                  : ""
              }
              disabled={!taskEditable || busy}
              onChange={(event) =>
                setTaskPayload(task.id, (c) => ({
                  ...c,
                  acceptance_items: event.target.value.split("\n"),
                }))
              }
            />
          </label>
        </div>
      );
    }

    if (task.intent === "create_workspace") {
      const refStr = String(taskPayload.requirement_ref || "");
      const refId = refStr.startsWith("$task:") ? refStr.slice(6) : "";
      const refStepNo = refId ? stepIndexById.get(refId) : undefined;
      return (
        <div className="chat-card-form">
          <div className="chat-card-mode-row">
            <span>创建方式</span>
            <div className="chat-card-segment">
              <button
                type="button"
                disabled={!taskEditable || busy}
                aria-pressed={taskPayload.kind !== "virtual"}
                onClick={() => setTaskPayload(task.id, (c) => ({ ...c, kind: "local" }))}
              >
                本机目录并挂载
              </button>
              <button
                type="button"
                disabled={!taskEditable || busy}
                aria-pressed={taskPayload.kind === "virtual"}
                onClick={() => setTaskPayload(task.id, (c) => ({ ...c, kind: "virtual" }))}
              >
                仅虚拟登记
              </button>
            </div>
          </div>
          <div className="chat-card-grid">
            <label>
              Workspace 名称
              <input
                value={String(taskPayload.slug || "")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, slug: event.target.value }))
                }
              />
            </label>
            <label>
              描述
              <input
                value={String(taskPayload.description || "")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, description: event.target.value }))
                }
              />
            </label>
          </div>
          {taskPreview.requirement_key ? (
            <p className="chat-card-meta">
              关联需求：{refStepNo ? `步骤 ${refStepNo} · ` : ""}
              <strong>{String(taskPreview.requirement_key)}</strong>{" "}
              {String(taskPreview.requirement_title || "")}
            </p>
          ) : null}
          {taskPayload.kind !== "virtual" ? (
            <p className="chat-card-meta">
              本机目录（创建后自动挂载仓库）：
              <code>
                {String(
                  taskPreview.local_root
                    ? `${String(taskPreview.local_root)}/cw-${String(taskPayload.slug || "")}`
                    : taskPreview.target_path || "尚未在设置页配置工作目录",
                )}
              </code>
            </p>
          ) : null}
          <div className="chat-card-repos">
            <div className="chat-card-repos-head">
              <span>挂载仓库（{repoEntries.length}）</span>
              {taskEditable && allRepos.length > 0 ? (
                <select
                  aria-label="添加仓库到工作区"
                  value=""
                  disabled={busy}
                  onChange={(event) => {
                    if (event.target.value) addRepoEntry(event.target.value, true, false);
                  }}
                >
                  <option value="">+ 添加已登记仓库</option>
                  {allRepos
                    .filter((r) => !repoEntries.some((entry) => entry.repository_id === r.id))
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.alias}
                      </option>
                    ))}
                </select>
              ) : null}
            </div>
            {repoEntries.length > 0 ? (
              <ul>
                {repoEntries.map((entry, idx) => (
                  <li
                    key={`${entry.repository_id || entry.alias}-${idx}`}
                    className="is-task-ws-repo"
                  >
                    <strong>
                      {entry.alias ||
                        allRepos.find((r) => r.id === entry.repository_id)?.alias ||
                        entry.repository_id}
                    </strong>
                    <input
                      aria-label="目标分支"
                      placeholder="分支名"
                      value={entry.branch}
                      disabled={!taskEditable || busy}
                      onChange={(event) =>
                        updateRepoEntry(idx, { branch: event.target.value }, true, false)
                      }
                    />
                    <input
                      aria-label="来源基线分支"
                      placeholder="基线分支，如 production"
                      value={entry.from_ref || ""}
                      disabled={!taskEditable || busy}
                      onChange={(event) =>
                        updateRepoEntry(idx, { from_ref: event.target.value }, true, false)
                      }
                    />
                    <select
                      aria-label="挂载方式"
                      value={entry.mode}
                      disabled={!taskEditable || busy}
                      onChange={(event) =>
                        updateRepoEntry(
                          idx,
                          { mode: event.target.value === "checkout" ? "checkout" : "worktree" },
                          true,
                          false,
                        )
                      }
                    >
                      <option value="worktree">Worktree</option>
                      <option value="checkout">Checkout</option>
                    </select>
                    {taskEditable ? (
                      <button
                        type="button"
                        className="chat-card-mini-btn"
                        onClick={() => removeRepoEntry(idx, true, false)}
                      >
                        移除
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="chat-card-meta">尚未选择挂载仓库，可在上方下拉添加。</p>
            )}
          </div>
        </div>
      );
    }

    if (task.intent === "schedule_requirement") {
      const changes: ScheduleChange[] = Array.isArray(taskPreview.changes)
        ? (taskPreview.changes as ScheduleChange[])
        : [];
      const loadingPreview = previewLoadingId === task.id;
      const previewErr = previewErrorById[task.id] || "";
      return (
        <div className="chat-card-form">
          <div className="chat-card-grid">
            <label>
              目标需求
              <input
                value={`${String(taskPayload.requirement_key || taskPreview.requirement_key || "")} ${String(taskPayload.requirement_title || taskPreview.requirement_title || "")}`.trim()}
                disabled
              />
            </label>
            <label>
              目标发布日期
              <input
                type="date"
                value={String(taskPayload.release_date || "")}
                disabled={!taskEditable || busy}
                onChange={(event) => void refreshTaskSchedulePreview(task, event.target.value)}
              />
            </label>
          </div>
          {loadingPreview ? <p className="chat-card-meta">正在重新计算版本号预览…</p> : null}
          {previewErr ? <p className="chat-card-error">{previewErr}</p> : null}
          {taskPreview.summary ? (
            <div className="chat-card-preview-box">
              <strong>{String(taskPreview.summary)}</strong>
              {changes.length > 0 ? (
                <ul>
                  {changes.map((change, idx) => (
                    <li key={idx}>
                      <span>{change.release_date || "未定日期"}</span>
                      <code>
                        {change.from_name
                          ? `${change.from_name} → ${change.to_name || ""}`
                          : change.to_name || ""}
                      </code>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    }

    if (task.intent === "create_repository") {
      return (
        <div className="chat-card-form">
          <div className="chat-card-grid">
            <label>
              仓库别名
              <input
                value={String(taskPayload.alias || "")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, alias: event.target.value }))
                }
              />
            </label>
            <label>
              基线分支
              <input
                value={String(taskPayload.commit_compare_branch || "production")}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({
                    ...c,
                    commit_compare_branch: event.target.value,
                  }))
                }
              />
            </label>
          </div>
          <label>
            远程仓库地址
            <input
              value={String(taskPayload.remote_url || "")}
              disabled={!taskEditable || busy}
              onChange={(event) =>
                setTaskPayload(task.id, (c) => ({ ...c, remote_url: event.target.value }))
              }
            />
          </label>
          <div className="chat-card-checks">
            <label>
              <input
                type="checkbox"
                checked={taskPayload.review_enabled !== false}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({ ...c, review_enabled: event.target.checked }))
                }
              />
              参与版本审查
            </label>
            <label>
              <input
                type="checkbox"
                checked={Boolean(taskPayload.clone_after_create)}
                disabled={!taskEditable || busy}
                onChange={(event) =>
                  setTaskPayload(task.id, (c) => ({
                    ...c,
                    clone_after_create: event.target.checked,
                  }))
                }
              />
              登记后立即克隆到本机
            </label>
          </div>
        </div>
      );
    }

    if (task.intent === "delete_requirement") {
      const mode = taskPayload.mode === "permanent" ? "permanent" : "cancel";
      return (
        <div className="chat-card-form">
          <div className="chat-card-mode-row">
            <span>处理方式</span>
            <div className="chat-card-segment">
              <button
                type="button"
                disabled={!taskEditable || busy || Boolean(taskPreview.already_cancelled)}
                aria-pressed={mode === "cancel"}
                onClick={() => setTaskPayload(task.id, (c) => ({ ...c, mode: "cancel" }))}
              >
                取消需求（进归档）
              </button>
              <button
                type="button"
                disabled={!taskEditable || busy}
                aria-pressed={mode === "permanent"}
                onClick={() => setTaskPayload(task.id, (c) => ({ ...c, mode: "permanent" }))}
              >
                彻底删除（不可恢复）
              </button>
            </div>
          </div>
          {mode === "permanent" ? (
            <div className="chat-card-danger-box" role="note">
              <AlertTriangle size={14} />
              <span>彻底删除将永久移除该需求、验收项与仓库映射，执行前将自动暂停二次确认。</span>
            </div>
          ) : null}
        </div>
      );
    }

    if (task.intent === "delete_workspace") {
      const warnings = Array.isArray(taskPreview.warnings)
        ? (taskPreview.warnings as string[])
        : [];
      const requiresConfirm = Boolean(taskPreview.requires_confirmation) && warnings.length > 0;
      const mountedHere = Boolean(taskPreview.mounted_here);
      return (
        <div className="chat-card-form">
          {mountedHere ? (
            <>
              <p className="chat-card-meta">
                本机目录：<code>{String(taskPreview.local_path || "")}</code>
              </p>
              <div className="chat-card-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(taskPayload.delete_definition)}
                    disabled={!taskEditable || busy}
                    onChange={(event) =>
                      setTaskPayload(task.id, (c) => ({
                        ...c,
                        delete_definition: event.target.checked,
                      }))
                    }
                  />
                  同步删除 Workspace 定义记录（不可恢复）
                </label>
              </div>
            </>
          ) : (
            <div className="chat-card-danger-box" role="note">
              <AlertTriangle size={14} />
              <span>当前电脑无本机副本，将直接删除共享 Workspace 定义记录（不可恢复）。</span>
            </div>
          )}
          {requiresConfirm ? (
            <div className="chat-card-warning-box" role="alert">
              <div className="chat-card-warning-head">
                <AlertTriangle size={14} />
                <strong>发现本地变更风险，需要二次确认</strong>
              </div>
              <ul>
                {warnings.map((warning, idx) => (
                  <li key={idx}>{warning}</li>
                ))}
              </ul>
              <label className="chat-card-confirm-check">
                <input
                  type="checkbox"
                  checked={Boolean(taskPayload.discard_changes)}
                  disabled={!taskEditable || busy}
                  onChange={(event) =>
                    setTaskPayload(task.id, (c) => ({
                      ...c,
                      discard_changes: event.target.checked,
                    }))
                  }
                />
                我已了解风险，确认丢弃本地未提交/未推送改动并继续删除
              </label>
            </div>
          ) : null}
        </div>
      );
    }

    if (
      task.intent === "update_requirement" ||
      task.intent === "update_workspace" ||
      task.intent === "update_release" ||
      task.intent === "update_repository"
    ) {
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
          addRepoEntry={(repoId) => addRepoEntry(repoId)}
          updateRepoEntry={(idx, patch) => updateRepoEntry(idx, patch)}
          removeRepoEntry={(idx) => removeRepoEntry(idx)}
          previewLoading={previewLoadingId === task.id}
          previewError={previewErrorById[task.id] || ""}
          refreshReleasePlanPreview={(nextDate) => refreshTaskReleasePlanPreview(task, nextDate)}
        />
      );
    }

    return null;
  }

  return (
    <article
      className={`chat-action-card chat-task-plan-card is-${liveCard.status}${pausedTask ? " is-paused" : ""}`}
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
          {!polling && liveCard.status === "cancelled" ? <XCircle size={12} /> : null}
          {headerStatus.text}
        </span>
      </header>

      <div className="chat-action-card-body">
        {summaryText ? <p className="chat-task-plan-summary">{summaryText}</p> : null}

        {succeededCount > 0 || polling ? (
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
              task.status !== "running" &&
              !pausedTask;
            const depLabels = (task.depends_on || [])
              .map((depId) => stepIndexById.get(depId))
              .filter((num): num is number => typeof num === "number");
            const skippedUpstream = (task.depends_on || []).some(
              (depId) => tasks.find((t) => t.id === depId)?.enabled === false,
            );
            const taskHref = typeof task.result?.href === "string" ? task.result.href : "";
            const taskLinkLabel =
              typeof task.result?.label === "string" ? task.result.label : "查看详情";
            const taskLocalPath = typeof task.result?.path === "string" ? task.result.path : "";
            const needsPauseBadge =
              task.status === "pending" &&
              (task.requires_confirm ||
                (task.intent === "schedule_requirement" &&
                  !String(task.payload.token || "").trim()));

            return (
              <li
                key={task.id}
                className={`chat-task-item is-${task.status}${!isEnabled ? " is-disabled" : ""}`}
              >
                <div className="chat-task-item-head">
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
                      <Loader2 size={14} className="chat-step-spin" />
                    ) : task.status === "succeeded" ? (
                      <CheckCircle2 size={14} />
                    ) : task.status === "waiting_confirm" ? (
                      <AlertTriangle size={14} />
                    ) : task.status === "failed" || task.status === "partial_failed" ? (
                      <AlertCircle size={14} />
                    ) : task.status === "skipped" ? (
                      <MinusCircle size={14} />
                    ) : (
                      <span className="chat-task-index">{idx + 1}</span>
                    )}
                  </span>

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
                        <span className="chat-task-intent-chip">
                          <TaskIntentIcon intent={task.intent} />
                          {INTENT_TAG_LABEL[task.intent]}
                        </span>
                        <strong className="chat-task-item-title">{task.title}</strong>
                        {depLabels.length > 0 ? (
                          <span className="chat-task-dep-tag">依赖步骤 {depLabels.join("、")}</span>
                        ) : null}
                        {needsPauseBadge ? (
                          <span className="chat-task-gate-tag">执行到此步暂停确认</span>
                        ) : null}
                      </div>
                      <p className="chat-task-item-sub">
                        {skippedUpstream && isEnabled
                          ? "前置步骤已取消勾选，执行时将自动跳过"
                          : formatTaskSummary(task, allRepos)}
                      </p>
                    </div>
                    <span className={`chat-task-status-pill is-${task.status}`}>
                      {TASK_STATUS_LABEL[task.status]}
                    </span>
                    <span className="chat-task-chevron" aria-hidden="true">
                      {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </span>
                  </button>
                </div>

                {task.error_message ? (
                  <p className="chat-card-error chat-task-item-error" role="alert">
                    {task.error_message}
                  </p>
                ) : null}

                {taskLocalPath || taskHref ? (
                  <div className="chat-task-item-outcome">
                    {taskLocalPath ? (
                      <span className="chat-card-meta">
                        本机路径：<code>{taskLocalPath}</code>
                      </span>
                    ) : null}
                    {taskHref ? (
                      <Link className="chat-card-link" to={taskHref}>
                        {taskLinkLabel} <ArrowRight size={13} />
                      </Link>
                    ) : null}
                  </div>
                ) : null}

                {isOpen ? (
                  <div className="chat-task-item-editor">{renderTaskEditor(task)}</div>
                ) : null}
              </li>
            );
          })}
        </ol>

        {liveCard.error_message &&
        !tasks.some((item) => item.error_message === liveCard.error_message) ? (
          <p className="chat-card-error" role="alert">
            {liveCard.error_message}
          </p>
        ) : null}
      </div>

      <footer className="chat-action-card-footer">
        {pausedTask ? (
          <>
            <button type="button" disabled={busy} onClick={() => cancel.mutate(card.id)}>
              取消剩余任务
            </button>
            <button
              type="button"
              className={isPausedDanger ? "danger" : "primary"}
              disabled={busy || pausedNeedsDiscardCheck || Boolean(previewLoadingId)}
              onClick={() => runExecute({ confirmedTaskId: pausedTask.id })}
            >
              <Play size={13} />
              {busy ? "执行中…" : "确认并继续执行"}
            </button>
          </>
        ) : liveCard.status === "partial_failed" || liveCard.status === "failed" ? (
          <>
            <button type="button" disabled={busy} onClick={() => cancel.mutate(card.id)}>
              取消
            </button>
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
            <button type="button" disabled={busy} onClick={() => cancel.mutate(card.id)}>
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

        {liveCard.status === "succeeded" && resultLinks.length > 0 ? (
          <div className="chat-task-footer-links">
            {resultLinks.map((item) => (
              <Link key={item.href} className="chat-card-link" to={item.href}>
                {item.label} <ArrowRight size={13} />
              </Link>
            ))}
          </div>
        ) : null}
      </footer>
    </article>
  );
}
