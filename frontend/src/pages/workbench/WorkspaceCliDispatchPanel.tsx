import { Play, ShieldAlert, Square, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiClientError } from "../../api/client.ts";
import {
  MANAGED_CLI_PERMISSION_OPTIONS,
  MANAGED_CLI_TOOL_OPTIONS,
  sortToolsByAvailability,
  useCancelManagedCliRun,
  useLaunchTool,
  useLocalSettings,
  useStartManagedCliRun,
  useWorkspaceCliRuns,
  type ManagedCliPermissionMode,
  type ManagedCliRun,
  type ManagedCliTool,
} from "../../api/local.ts";
import { ManagedCliThreadView } from "../../components/ManagedCliThreadView.tsx";
import { ToastMessage } from "../../components/Ui.tsx";

const CLI_STATUS_LABEL: Record<ManagedCliRun["status"], string> = {
  running: "运行中",
  succeeded: "已完成",
  failed: "执行失败",
  cancelled: "已中止",
};

function formatShortTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function cliToolLabel(tool: ManagedCliTool): string {
  return MANAGED_CLI_TOOL_OPTIONS.find((item) => item.id === tool)?.label || tool;
}

type ThreadGroup = {
  threadId: string;
  rootRunId: string;
  latest: ManagedCliRun;
  turnCount: number;
};

export function WorkspaceCliDispatchPanel({
  workspaceId,
  open,
}: {
  workspaceId: string;
  open: boolean;
}) {
  const [tool, setTool] = useState<ManagedCliTool>("claudecode-cli");
  const [permissionMode, setPermissionMode] = useState<ManagedCliPermissionMode>("edit");
  const [prompt, setPrompt] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [justStartedRun, setJustStartedRun] = useState<ManagedCliRun | null>(null);
  const [injectedNotice, setInjectedNotice] = useState("");

  const localSettings = useLocalSettings();
  const orderedCliTools = useMemo(
    () => sortToolsByAvailability(MANAGED_CLI_TOOL_OPTIONS, localSettings.data?.toolAvailability),
    [localSettings.data?.toolAvailability],
  );
  const selectedCliOption = orderedCliTools.find((opt) => opt.id === tool) || orderedCliTools[0];
  useEffect(() => {
    if (!localSettings.data?.toolAvailability) return;
    const current = orderedCliTools.find((opt) => opt.id === tool);
    if (current && !current.available) {
      const firstAvailable = orderedCliTools.find((opt) => opt.available);
      if (firstAvailable) setTool(firstAvailable.id);
    }
  }, [localSettings.data?.toolAvailability, orderedCliTools, tool]);

  const runsQuery = useWorkspaceCliRuns(workspaceId, true);
  const launch = useLaunchTool();
  const startRun = useStartManagedCliRun();
  const cancelRun = useCancelManagedCliRun();

  const threadGroups = useMemo<ThreadGroup[]>(() => {
    const items = [...(runsQuery.data?.items ?? [])];
    if (
      justStartedRun &&
      justStartedRun.workspaceId === workspaceId &&
      !items.some((i) => i.runId === justStartedRun.runId)
    ) {
      items.unshift(justStartedRun);
    }
    const map = new Map<string, ManagedCliRun[]>();
    for (const item of items) {
      const tid = item.threadId || item.runId;
      const list = map.get(tid) ?? [];
      list.push(item);
      map.set(tid, list);
    }
    const groups: ThreadGroup[] = [];
    for (const [threadId, list] of map.entries()) {
      const sorted = [...list].sort(
        (a, b) => (a.turnIndex || 1) - (b.turnIndex || 1) || a.startedAt.localeCompare(b.startedAt),
      );
      const root = sorted[0];
      const latest = sorted[sorted.length - 1];
      groups.push({
        threadId,
        rootRunId: root.runId,
        latest,
        turnCount: sorted.length,
      });
    }
    return groups.sort((a, b) => b.latest.startedAt.localeCompare(a.latest.startedAt));
  }, [justStartedRun, runsQuery.data?.items, workspaceId]);

  const activeGroup =
    threadGroups.find((group) => group.threadId === selectedThreadId) ||
    threadGroups.find((group) => group.latest.status === "running") ||
    null;

  const busy = launch.isPending || startRun.isPending;
  const actionError =
    launch.error instanceof ApiClientError
      ? launch.error.message
      : startRun.error instanceof ApiClientError
        ? startRun.error.message
        : cancelRun.error instanceof ApiClientError
          ? cancelRun.error.message
          : "";

  async function handleInteractiveInject() {
    setInjectedNotice("");
    const result = await launch.mutateAsync({
      workspaceId,
      ide: tool,
      writeHandoff: true,
      handoffNote: prompt.trim() || undefined,
      injectPrompt: true,
      initialPrompt: prompt.trim() || undefined,
    });
    setInjectedNotice(
      result.injectedPrompt
        ? `已写入 ${result.briefFilename || ".cwm-handoff.md"} 并免复制自动注入开局提示词启动 ${cliToolLabel(tool)}`
        : `已启动 ${cliToolLabel(tool)}`,
    );
  }

  async function handleManagedRun() {
    setInjectedNotice("");
    const res = await startRun.mutateAsync({
      workspaceId,
      tool,
      prompt: prompt.trim(),
      permissionMode,
      writeHandoff: true,
    });
    setJustStartedRun(res.run);
    setSelectedThreadId(res.run.threadId || res.run.runId);
  }

  if (!open && threadGroups.length === 0) return null;

  return (
    <div className="workspace-cli-dispatch">
      {open ? (
        <div className="workspace-cli-form" aria-label="派发任务给本机 CLI Agent">
          <div className="workspace-cli-form-row">
            <label>
              本机 CLI Agent
              <select
                aria-label="选择本机 CLI Agent"
                value={tool}
                disabled={busy}
                onChange={(event) => setTool(event.target.value as ManagedCliTool)}
              >
                {orderedCliTools.map((opt) => (
                  <option key={opt.id} value={opt.id} disabled={!opt.available}>
                    {opt.label}（{opt.available ? opt.summary : "本机未安装"}）
                  </option>
                ))}
              </select>
            </label>
            <label>
              托管权限档位
              <select
                aria-label="托管权限档位"
                value={permissionMode}
                disabled={busy}
                onChange={(event) =>
                  setPermissionMode(event.target.value as ManagedCliPermissionMode)
                }
              >
                {MANAGED_CLI_PERMISSION_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {permissionMode === "auto" ? (
            <p className="cli-auto-warning" role="status">
              <ShieldAlert size={13} />
              <span>
                高危提示：全自动高权限将跳过 CLI
                交互权限审批并自动执行编辑与命令，请仅在隔离工作分支使用。
              </span>
            </p>
          ) : null}
          <label>
            任务指令（自动附带 <code>.cwm-handoff.md</code>{" "}
            需求与仓库上下文，留空则使用默认开局提示词）
            <textarea
              aria-label="派发给 CLI Agent 的任务指令"
              rows={2}
              value={prompt}
              disabled={busy}
              placeholder="例如：核对验收项第 2 条并补充回归单测，完成后输出改动摘要"
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>
          <div className="workspace-cli-form-actions">
            <button
              type="button"
              disabled={busy || !selectedCliOption.available}
              title={selectedCliOption.available ? undefined : "本机未检测到所选 CLI 工具"}
              onClick={() => void handleInteractiveInject()}
            >
              <Terminal size={13} />
              {launch.isPending ? "启动中…" : "免复制启动终端"}
            </button>
            <button
              type="button"
              className={permissionMode === "auto" ? "danger" : "primary"}
              disabled={busy || !selectedCliOption.available}
              title={selectedCliOption.available ? undefined : "本机未检测到所选 CLI 工具"}
              onClick={() => void handleManagedRun()}
            >
              <Play size={13} />
              {startRun.isPending ? "启动中…" : "后台托管运行"}
            </button>
          </div>
          {injectedNotice ? <ToastMessage>{injectedNotice}</ToastMessage> : null}
          {actionError ? <p role="alert">{actionError}</p> : null}
        </div>
      ) : null}

      {threadGroups.length > 0 ? (
        <div className="workspace-cli-runs" aria-label="托管 CLI 运行记录">
          <div className="workspace-cli-runs-head">
            <strong>托管 CLI 运行线程</strong>
            <small>{threadGroups.length} 条</small>
          </div>
          <div className="workspace-cli-runs-list">
            {threadGroups.slice(0, 6).map((group) => {
              const run = group.latest;
              const isSelected = activeGroup?.threadId === group.threadId;
              const diffSummary = run.acceptance?.hasChanges
                ? `${run.acceptance.totals.changedFiles} 文件 +${run.acceptance.totals.insertions}/-${run.acceptance.totals.deletions}`
                : "";
              return (
                <div
                  key={group.threadId}
                  className={"workspace-cli-run-item" + (isSelected ? " is-selected" : "")}
                >
                  <button
                    type="button"
                    className="workspace-cli-run-btn"
                    onClick={() => setSelectedThreadId(isSelected ? "" : group.threadId)}
                  >
                    <span className="session-tool">{cliToolLabel(run.tool)}</span>
                    <span className="workspace-cli-run-text">
                      <strong>{run.prompt.slice(0, 100)}</strong>
                      <small>
                        {group.turnCount > 1 ? `${group.turnCount} 轮 · ` : ""}
                        {diffSummary ? `${diffSummary} · ` : ""}
                        {formatShortTime(run.startedAt)}
                      </small>
                    </span>
                  </button>
                  <span
                    className={
                      "session-status " +
                      (run.status === "running"
                        ? "processing"
                        : run.status === "succeeded"
                          ? "completed"
                          : run.status === "cancelled"
                            ? "interrupted"
                            : "failed")
                    }
                  >
                    {CLI_STATUS_LABEL[run.status]}
                  </span>
                  {run.status === "running" ? (
                    <button
                      type="button"
                      className="workspace-cli-cancel-btn"
                      disabled={cancelRun.isPending}
                      onClick={() =>
                        cancelRun.mutate({
                          runId: run.runId,
                          workspaceId,
                          threadId: group.threadId,
                        })
                      }
                    >
                      <Square size={11} />
                      中止
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
          {activeGroup ? (
            <ManagedCliThreadView
              workspaceId={workspaceId}
              rootRunId={activeGroup.rootRunId}
              initialRun={activeGroup.latest}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
