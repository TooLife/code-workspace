import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ApiClientError } from "../api/client.ts";
import {
  MANAGED_CLI_PERMISSION_OPTIONS,
  MANAGED_CLI_TOOL_OPTIONS,
  sortToolsByAvailability,
  streamManagedCliRun,
  useCancelManagedCliRun,
  useCliRunThread,
  useHandoffCliRunToGui,
  useLaunchTool,
  useLocalSettings,
  useStartManagedCliRun,
  type AcceptanceFileChange,
  type ManagedCliAcceptanceReport,
  type ManagedCliPermissionMode,
  type ManagedCliRun,
  type ManagedCliTool,
} from "../api/local.ts";
import {
  buildCliNarrative,
  buildProcessSummaryLabel,
  type NarrativeBlock,
  type NarrativeToolCall,
  type NarrativeToolGroup,
} from "../lib/cli-narrative.ts";

const STATUS_LABEL: Record<ManagedCliRun["status"], string> = {
  running: "运行中",
  succeeded: "已完成",
  failed: "执行失败",
  cancelled: "已中止",
};

const PERMISSION_LABEL: Record<ManagedCliPermissionMode, string> = {
  plan: "只读 plan",
  edit: "编辑 edit",
  auto: "全自动 auto",
};

function toolLabel(tool: ManagedCliTool): string {
  return MANAGED_CLI_TOOL_OPTIONS.find((item) => item.id === tool)?.label || tool;
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

function formatTokens(run: ManagedCliRun): string {
  const u = run.usage;
  if (u?.inputTokens === undefined && u?.outputTokens === undefined) return "";
  const inp = u.inputTokens ?? 0;
  const out = u.outputTokens ?? 0;
  const base = `${inp.toLocaleString()}↑ / ${out.toLocaleString()}↓ tok`;
  if (u.costUsd !== undefined && u.costUsd > 0) {
    return `${base} · $${u.costUsd.toFixed(4)}`;
  }
  return base;
}

function formatUsage(run: ManagedCliRun): string {
  const parts: string[] = [];
  if (run.durationMs) parts.push(formatDuration(run.durationMs));
  const tokens = formatTokens(run);
  if (tokens) parts.push(tokens);
  return parts.join(" · ");
}

function normalizeUiRun(run: ManagedCliRun): ManagedCliRun {
  const tier =
    run.tier === "tier1" || run.tier === "tier2"
      ? run.tier
      : run.tool === "claudecode-cli" || run.tool === "cursor-cli" || run.tool === "grok-cli"
        ? "tier1"
        : "tier2";
  return {
    ...run,
    threadId: run.threadId || run.runId,
    turnIndex: typeof run.turnIndex === "number" && run.turnIndex >= 1 ? run.turnIndex : 1,
    tier,
    permissionMode:
      run.permissionMode === "plan" ||
      run.permissionMode === "edit" ||
      run.permissionMode === "auto"
        ? run.permissionMode
        : "edit",
    events: Array.isArray(run.events) ? run.events : [],
    output: typeof run.output === "string" ? run.output : "",
  };
}

function renderDiffLines(patch: string) {
  return patch.split("\n").map((line, index) => {
    const cls =
      line.startsWith("+++") || line.startsWith("---")
        ? "cli-diff-meta"
        : line.startsWith("@@")
          ? "cli-diff-hunk"
          : line.startsWith("+")
            ? "cli-diff-add"
            : line.startsWith("-")
              ? "cli-diff-del"
              : "cli-diff-ctx";
    return (
      <div key={index} className={cls}>
        {line || " "}
      </div>
    );
  });
}

function AcceptanceFileRow({ file }: { file: AcceptanceFileChange }) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = Boolean(file.patch);
  return (
    <div className="cli-accept-file">
      <button
        type="button"
        className="cli-accept-file-head"
        aria-label={`查看文件 Diff：${file.path}`}
        disabled={!canExpand}
        onClick={() => canExpand && setExpanded((prev) => !prev)}
      >
        <span className="cli-accept-file-left">
          {canExpand ? (
            expanded ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )
          ) : (
            <FileCode2 size={13} />
          )}
          <span className={`cli-accept-status is-${file.status === "??" ? "new" : file.status}`}>
            {file.status}
          </span>
          <code className="cli-accept-path">{file.path}</code>
          {file.preexistingDirty ? <span className="cli-accept-tag">运行前已脏</span> : null}
        </span>
        <span className="cli-accept-stat">
          {file.binary ? (
            <small>二进制</small>
          ) : (
            <>
              <span className="cli-stat-add">+{file.insertions}</span>
              <span className="cli-stat-del">-{file.deletions}</span>
            </>
          )}
        </span>
      </button>
      {expanded && file.patch ? (
        <pre className="cli-diff-viewer" aria-label={`Diff ${file.path}`}>
          {renderDiffLines(file.patch)}
        </pre>
      ) : null}
    </div>
  );
}

function desktopHandoffLabel(tool: ManagedCliTool, hasSession: boolean): string {
  if (tool === "claudecode-cli")
    return hasSession ? "在 Claude App 继续对话" : "在 Claude App 打开";
  if (tool === "cursor-cli") return hasSession ? "在 Cursor 继续对话" : "在 Cursor 打开";
  if (tool === "codex-cli") return hasSession ? "在 Codex App 继续" : "在 Codex App 打开";
  if (tool === "opencode-cli") return "在 OpenCode App 打开";
  return hasSession ? "在 Grok 终端继续" : "打开 Grok 终端";
}

function desktopHandoffIde(tool: ManagedCliTool): string {
  if (tool === "claudecode-cli") return "claude";
  if (tool === "cursor-cli") return "cursor-agent";
  if (tool === "codex-cli") return "codex";
  if (tool === "opencode-cli") return "opencode";
  return "grok-cli";
}

const ACCEPTANCE_QUICK_IDES = [
  { id: "cursor-agent" as const, label: "Cursor Agent" },
  { id: "grok-build" as const, label: "Grok Build" },
  { id: "vscode" as const, label: "VS Code" },
];

function AcceptancePanel({
  acceptance,
  workspaceId,
  permissionMode,
  runStatus,
  runId,
  tool,
  hasExternalSession,
}: {
  acceptance: ManagedCliAcceptanceReport;
  workspaceId: string;
  permissionMode: ManagedCliPermissionMode;
  runStatus: ManagedCliRun["status"];
  runId: string;
  tool: ManagedCliTool;
  hasExternalSession: boolean;
}) {
  const launch = useLaunchTool();
  const handoffGui = useHandoffCliRunToGui();
  const localSettings = useLocalSettings();
  const toolAvailability = localSettings.data?.toolAvailability;
  const quickIdes = sortToolsByAvailability(ACCEPTANCE_QUICK_IDES, toolAvailability);
  const handoffAvailable =
    toolAvailability === undefined ? true : toolAvailability[desktopHandoffIde(tool)] === true;
  const [launchNotice, setLaunchNotice] = useState("");
  const changedRepos = acceptance.repos.filter(
    (repo) => repo.files.length > 0 || repo.newCommits.length > 0,
  );
  const untouchedCount = acceptance.totals.untouchedPreexistingFiles ?? 0;
  const req = acceptance.requirement;
  const checkedCount = req ? req.acceptanceItems.filter((item) => item.checked).length : 0;

  if (runStatus === "failed" && !acceptance.hasChanges) {
    return null;
  }

  async function openInIde(ide: "cursor-agent" | "grok-build" | "vscode") {
    setLaunchNotice("");
    try {
      await launch.mutateAsync({ workspaceId, ide, writeHandoff: false });
      const label = ACCEPTANCE_QUICK_IDES.find((item) => item.id === ide)?.label || ide;
      setLaunchNotice(`已在 ${label} 中打开 Workspace`);
    } catch {
      // handled via launch.error
    }
  }

  async function continueInDesktopApp() {
    setLaunchNotice("");
    try {
      const res = await handoffGui.mutateAsync({ runId });
      setLaunchNotice(
        res.mode === "session_resume"
          ? `已在 ${res.label} 中恢复当前会话继续对话`
          : `已在 ${res.label} 中打开当前目录${res.copiedPrompt ? "，并已复制继续指令到剪贴板" : ""}`,
      );
    } catch {
      // handled via handoffGui.error
    }
  }

  const panelError =
    launch.error instanceof ApiClientError
      ? launch.error.message
      : handoffGui.error instanceof ApiClientError
        ? handoffGui.error.message
        : "";

  return (
    <section className="cli-acceptance-card" aria-label="统一 Git Diff 验收闭环">
      <header className="cli-acceptance-head">
        <div className="cli-acceptance-title">
          <GitBranch size={14} />
          <strong>代码变更验收</strong>
          {acceptance.hasChanges ? (
            <span className="cli-acceptance-metrics">
              {acceptance.totals.changedRepos}/{acceptance.totals.scannedRepos} 仓 ·{" "}
              {acceptance.totals.changedFiles} 文件 ·{" "}
              <span className="cli-stat-add">+{acceptance.totals.insertions}</span>{" "}
              <span className="cli-stat-del">-{acceptance.totals.deletions}</span>
              {acceptance.totals.newCommits > 0 ? ` · ${acceptance.totals.newCommits} 新提交` : ""}
            </span>
          ) : (
            <span className="cli-acceptance-metrics">
              {permissionMode === "plan"
                ? `只读 plan 模式 · 已校验 ${acceptance.totals.scannedRepos} 个仓库，未修改本地代码`
                : `已扫描 ${acceptance.totals.scannedRepos} 个仓库 · 本轮未产生代码改动`}
            </span>
          )}
        </div>
        <div className="cli-acceptance-actions">
          <button
            type="button"
            className={"primary" + (!handoffAvailable ? " is-unavailable" : "")}
            disabled={handoffGui.isPending || launch.isPending || !handoffAvailable}
            title={handoffAvailable ? undefined : "本机未检测到对应桌面端或终端工具"}
            onClick={() => void continueInDesktopApp()}
          >
            <ExternalLink size={12} />
            {handoffGui.isPending ? "正在拉起…" : desktopHandoffLabel(tool, hasExternalSession)}
          </button>
          {quickIdes.map((item) => (
            <button
              key={item.id}
              type="button"
              className={!item.available ? "is-unavailable" : undefined}
              disabled={launch.isPending || handoffGui.isPending || !item.available}
              title={item.available ? undefined : "本机未检测到该工具，可在设置页配置命令路径"}
              onClick={() => void openInIde(item.id)}
            >
              <ExternalLink size={12} />
              {item.label}
            </button>
          ))}
        </div>
      </header>

      {untouchedCount > 0 ? (
        <p className="cli-preexisting-note">
          另有 {untouchedCount} 个运行前已存在的未提交文件（本轮未触动，已自动排除）
        </p>
      ) : null}

      {launchNotice ? <p className="cli-acceptance-notice">{launchNotice}</p> : null}
      {panelError ? (
        <p className="cli-inline-error" role="alert">
          {panelError}
        </p>
      ) : null}

      {changedRepos.length > 0 ? (
        <div className="cli-accept-repos">
          {changedRepos.map((repo) => (
            <div key={repo.folderPath} className="cli-accept-repo">
              <div className="cli-accept-repo-head">
                <strong>{repo.alias}</strong>
                {repo.branch ? <code>{repo.branch}</code> : null}
                <span className="cli-accept-stat">
                  <span className="cli-stat-add">+{repo.insertions}</span>
                  <span className="cli-stat-del">-{repo.deletions}</span>
                </span>
              </div>
              {repo.newCommits.length > 0 ? (
                <ul className="cli-accept-commits">
                  {repo.newCommits.map((commit) => (
                    <li key={commit.sha}>
                      <GitCommitHorizontal size={12} />
                      <code>{commit.sha}</code>
                      <span>{commit.subject}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="cli-accept-files">
                {repo.files.map((file) => (
                  <AcceptanceFileRow key={file.path} file={file} />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {req && req.acceptanceItems.length > 0 ? (
        <details className="cli-accept-checklist">
          <summary>
            需求验收项对照（{req.key ? `${req.key} ` : ""}
            {checkedCount}/{req.acceptanceItems.length}）
          </summary>
          <ul>
            {req.acceptanceItems.map((item, idx) => (
              <li key={idx} className={item.checked ? "is-checked" : ""}>
                <span>{item.checked ? "✓" : "○"}</span>
                <span>{item.content}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function PairedToolRow({ tool }: { tool: NarrativeToolCall }) {
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(
    (tool.inputDetail && tool.inputDetail !== tool.target) ||
    tool.resultDetail ||
    tool.resultSummary,
  );
  return (
    <div className={`cli-tool-row is-${tool.status}`}>
      <button
        type="button"
        className="cli-tool-row-head"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => hasDetail && setOpen((prev) => !prev)}
      >
        <span className="cli-tool-name">{tool.toolName}</span>
        <span className="cli-tool-target" title={tool.target}>
          {tool.target}
        </span>
        <span className={`cli-tool-state is-${tool.status}`}>
          {tool.status === "running" ? (
            <Loader2 size={11} className="chat-step-spin" />
          ) : tool.status === "error" ? (
            "失败"
          ) : (
            <Check size={11} />
          )}
        </span>
        {hasDetail ? (
          open ? (
            <ChevronDown size={12} className="cli-tool-chevron" />
          ) : (
            <ChevronRight size={12} className="cli-tool-chevron" />
          )
        ) : null}
      </button>
      {open && hasDetail ? (
        <div className="cli-tool-row-detail">
          {tool.inputDetail && tool.inputDetail !== tool.target ? (
            <pre className="cli-event-detail">{tool.inputDetail}</pre>
          ) : null}
          {tool.resultDetail || tool.resultSummary ? (
            <pre className={`cli-event-detail${tool.status === "error" ? " is-error" : ""}`}>
              {tool.resultDetail || tool.resultSummary}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolGroupCard({ group }: { group: NarrativeToolGroup }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`cli-tool-group${group.errorCount > 0 && !group.recovered ? " is-error" : ""}`}>
      <button
        type="button"
        className="cli-tool-group-head"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="cli-tool-group-left">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Wrench size={12} className="cli-tool-group-icon" />
          <span className="cli-tool-group-title">{group.summary}</span>
        </span>
        <span className="cli-tool-group-meta">
          {group.breakdown ? <code>{group.breakdown}</code> : null}
          {group.errorCount > 0 ? (
            <span className={`cli-mini-badge ${group.recovered ? "is-warn" : "is-error"}`}>
              {group.recovered ? "已重试恢复" : `${group.errorCount} 次失败`}
            </span>
          ) : null}
        </span>
      </button>
      {open ? (
        <div className="cli-tool-group-body">
          {group.tools.map((tool) => (
            <PairedToolRow key={`${group.id}-${tool.id}-${tool.seq}`} tool={tool} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ThinkingBlock({ summary, detail }: { summary: string; detail: string }) {
  const [open, setOpen] = useState(false);
  const canExpand = detail.length > summary.length + 10 || detail.includes("\n");
  return (
    <div className="cli-rail-item is-thinking">
      <span className="cli-rail-dot" aria-hidden="true" />
      <div className="cli-thinking-block">
        <button
          type="button"
          className="cli-thinking-toggle"
          disabled={!canExpand}
          aria-expanded={canExpand ? open : undefined}
          onClick={() => canExpand && setOpen((prev) => !prev)}
        >
          <span className="cli-thinking-label">思考</span>
          {canExpand ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}
        </button>
        <p className={`cli-thinking-text${open ? " is-expanded" : ""}`}>
          {open ? detail : summary}
        </p>
      </div>
    </div>
  );
}

function NarrativeRail({
  blocks,
  activeCall,
  running,
  turnIndex,
}: {
  blocks: NarrativeBlock[];
  activeCall: NarrativeToolCall | null;
  running: boolean;
  turnIndex: number;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = railRef.current;
    if (el && running) {
      el.scrollTop = el.scrollHeight;
    }
  }, [blocks.length, activeCall?.seq, running]);

  return (
    <div
      ref={railRef}
      className="cli-narrative-rail"
      aria-label={`Turn ${turnIndex} 结构化执行轨迹`}
    >
      {blocks.map((block) => {
        if (block.kind === "thinking") {
          return <ThinkingBlock key={block.id} summary={block.summary} detail={block.detail} />;
        }
        if (block.kind === "stage") {
          return (
            <div key={block.id} className="cli-rail-item is-stage">
              <span className="cli-rail-dot is-stage" aria-hidden="true" />
              <div className="cli-stage-block">
                <div className="cli-stage-label">阶段进展 {block.stageIndex}</div>
                <div className="cli-stage-md">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{block.text}</ReactMarkdown>
                </div>
              </div>
            </div>
          );
        }
        if (block.kind === "tool_group") {
          return (
            <div key={block.id} className="cli-rail-item is-tool-group">
              <span className="cli-rail-dot" aria-hidden="true" />
              <ToolGroupCard group={block} />
            </div>
          );
        }
        if (block.kind === "error") {
          return (
            <div key={block.id} className="cli-rail-item is-error">
              <span className="cli-rail-dot is-error" aria-hidden="true" />
              <div className="cli-rail-error">
                <AlertCircle size={12} />
                <span>{block.text}</span>
              </div>
            </div>
          );
        }
        return (
          <div key={block.id} className="cli-rail-item is-status">
            <span className="cli-rail-dot" aria-hidden="true" />
            <span className="cli-rail-status-text">{block.text}</span>
          </div>
        );
      })}

      {running ? (
        <div className="cli-rail-item is-live">
          <span className="cli-rail-dot is-live" aria-hidden="true" />
          <div className="cli-live-step">
            <Loader2 size={12} className="chat-step-spin" />
            {activeCall ? (
              <>
                <span className="cli-live-step-label">正在执行 {activeCall.toolName}</span>
                <code className="cli-live-step-target" title={activeCall.target}>
                  {activeCall.target}
                </code>
              </>
            ) : (
              <span className="cli-live-step-label">正在思考下一步…</span>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ManagedCliThreadView({
  workspaceId,
  rootRunId,
  initialRun,
  compact = false,
}: {
  workspaceId: string;
  rootRunId: string;
  initialRun?: ManagedCliRun | null;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const threadQuery = useCliRunThread(rootRunId, Boolean(rootRunId));
  const startRun = useStartManagedCliRun();
  const cancelRun = useCancelManagedCliRun();

  const [liveById, setLiveById] = useState<Record<string, ManagedCliRun>>({});
  const [selectedRunId, setSelectedRunId] = useState("");
  const [showRawLog, setShowRawLog] = useState(false);
  const [processOpenByRun, setProcessOpenByRun] = useState<Record<string, boolean>>({});
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [permissionMode, setPermissionMode] = useState<ManagedCliPermissionMode | "">("");
  const [retryTool, setRetryTool] = useState<ManagedCliTool | "">("");
  const streamAbortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLPreElement | null>(null);

  const turns = useMemo(() => {
    const map = new Map<string, ManagedCliRun>();
    if (initialRun) map.set(initialRun.runId, normalizeUiRun(initialRun));
    for (const item of threadQuery.data?.items ?? []) {
      map.set(item.runId, normalizeUiRun(item));
    }
    const targetThreadId =
      threadQuery.data?.threadId || initialRun?.threadId || initialRun?.runId || rootRunId;
    for (const [id, live] of Object.entries(liveById)) {
      const normalized = normalizeUiRun(live);
      if (normalized.threadId === targetThreadId || id === rootRunId) {
        map.set(id, normalized);
      }
    }
    return [...map.values()].sort(
      (a, b) => a.turnIndex - b.turnIndex || a.startedAt.localeCompare(b.startedAt),
    );
  }, [initialRun, liveById, rootRunId, threadQuery.data?.items, threadQuery.data?.threadId]);

  const latestTurn = turns[turns.length - 1] || null;
  const runningTurn = turns.find((item) => item.status === "running") || null;
  const activeTurn =
    (selectedRunId ? turns.find((item) => item.runId === selectedRunId) : null) || latestTurn;

  // 新轮出现时自动跟随到最新轮次
  const prevTurnCountRef = useRef(0);
  useEffect(() => {
    if (turns.length > prevTurnCountRef.current && latestTurn) {
      setSelectedRunId(latestTurn.runId);
      setShowRawLog(false);
    }
    prevTurnCountRef.current = turns.length;
  }, [turns.length, latestTurn]);

  useEffect(() => {
    if (!runningTurn) return;
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    const targetId = runningTurn.runId;

    void streamManagedCliRun(
      targetId,
      {
        onMeta: (run) => {
          setLiveById((prev) => ({ ...prev, [run.runId]: normalizeUiRun(run) }));
        },
        onEvent: (payload) => {
          setLiveById((prev) => {
            const current = normalizeUiRun(prev[targetId] ?? runningTurn);
            const exists = current.events.some((item) => item.seq === payload.event.seq);
            const events = exists ? current.events : [...current.events, payload.event];
            return {
              ...prev,
              [targetId]: {
                ...current,
                events,
                ...(payload.externalSessionId
                  ? { externalSessionId: payload.externalSessionId }
                  : {}),
                ...(payload.model ? { model: payload.model } : {}),
                ...(payload.usage ? { usage: { ...(current.usage ?? {}), ...payload.usage } } : {}),
                ...(payload.finalSummary ? { finalSummary: payload.finalSummary } : {}),
              },
            };
          });
        },
        onChunk: (chunk) => {
          setLiveById((prev) => {
            const current = normalizeUiRun(prev[targetId] ?? runningTurn);
            return {
              ...prev,
              [targetId]: { ...current, output: current.output + chunk },
            };
          });
        },
        onDone: (run) => {
          const normalized = normalizeUiRun(run);
          setLiveById((prev) => ({ ...prev, [normalized.runId]: normalized }));
          void queryClient.invalidateQueries({ queryKey: ["cli-run-thread", rootRunId] });
          void queryClient.invalidateQueries({ queryKey: ["cli-run-thread", normalized.threadId] });
          void queryClient.invalidateQueries({ queryKey: ["workspace-cli-runs", workspaceId] });
          void queryClient.invalidateQueries({ queryKey: ["agent-sessions", workspaceId] });
          void queryClient.invalidateQueries({ queryKey: ["mount-commits", workspaceId] });
        },
      },
      controller.signal,
    ).catch(() => undefined);

    return () => {
      controller.abort();
    };
  }, [runningTurn?.runId, runningTurn?.status, queryClient, rootRunId, workspaceId]);

  useEffect(() => {
    if (!activeTurn || activeTurn.status !== "running") return;
    const startMs = Date.parse(activeTurn.startedAt) || Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [activeTurn?.runId, activeTurn?.startedAt, activeTurn?.status]);

  useEffect(() => {
    const el = logRef.current;
    if (el && showRawLog) el.scrollTop = el.scrollHeight;
  }, [activeTurn?.output, showRawLog]);

  const narrative = useMemo(
    () => (activeTurn ? buildCliNarrative(activeTurn) : null),
    [activeTurn],
  );

  const latestAcceptance = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].acceptance) return turns[i].acceptance;
    }
    return null;
  }, [turns]);

  if (!latestTurn || !activeTurn || !narrative) {
    return threadQuery.isLoading ? (
      <div className="cli-thread-loading">
        <Loader2 size={13} className="chat-step-spin" />
        <span>正在加载托管编码会话…</span>
      </div>
    ) : null;
  }

  const effectivePermission: ManagedCliPermissionMode =
    permissionMode || latestTurn.permissionMode || "edit";
  const defaultFallbackTool: ManagedCliTool =
    latestTurn.tool === "claudecode-cli" ? "cursor-cli" : "claudecode-cli";
  const effectiveRetryTool: ManagedCliTool = retryTool || defaultFallbackTool;
  const canNativeResume = Boolean(latestTurn.tier === "tier1" && latestTurn.externalSessionId);
  const followUpDisabled = Boolean(runningTurn) || startRun.isPending || !followUpPrompt.trim();

  const isViewingLatest = activeTurn.runId === latestTurn.runId;
  const isTurnRunning = activeTurn.status === "running";
  const hasStructuredTrace =
    activeTurn.tier === "tier1" && (narrative.blocks.length > 0 || Boolean(narrative.activeCall));
  const showRawPanel =
    showRawLog ||
    (!hasStructuredTrace && (isTurnRunning || (!activeTurn.finalSummary && !activeTurn.error)));
  const defaultProcessOpen = !activeTurn.finalSummary;
  const processOpen = processOpenByRun[activeTurn.runId] ?? defaultProcessOpen;
  const processSummary = buildProcessSummaryLabel(narrative.stats);
  const usageLine = formatUsage(activeTurn);
  const tokensLine = formatTokens(activeTurn);

  const sessionTooltipParts: string[] = [];
  if (activeTurn.externalSessionId) {
    sessionTooltipParts.push(`外部会话 ID：${activeTurn.externalSessionId}`);
  }
  sessionTooltipParts.push(
    activeTurn.tier === "tier1" ? "协议：结构化流式" : "协议：通用纯文本托管",
  );

  async function copySummary() {
    if (!activeTurn?.finalSummary) return;
    try {
      await navigator.clipboard.writeText(activeTurn.finalSummary);
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 1800);
    } catch {
      // ignore clipboard errors in headless environments
    }
  }

  async function handleFollowUp() {
    if (!latestTurn || !followUpPrompt.trim()) return;
    const text = followUpPrompt.trim();
    const res = await startRun.mutateAsync({
      workspaceId,
      tool: latestTurn.tool,
      prompt: text,
      permissionMode: effectivePermission,
      resumeRunId: latestTurn.runId,
    });
    setFollowUpPrompt("");
    setLiveById((prev) => ({ ...prev, [res.run.runId]: normalizeUiRun(res.run) }));
  }

  async function handleRetryWithTool() {
    if (!latestTurn) return;
    const res = await startRun.mutateAsync({
      workspaceId,
      tool: effectiveRetryTool,
      prompt: latestTurn.prompt,
      permissionMode: effectivePermission,
      resumeRunId: latestTurn.runId,
      writeHandoff: true,
    });
    setLiveById((prev) => ({ ...prev, [res.run.runId]: normalizeUiRun(res.run) }));
  }

  const actionError =
    startRun.error instanceof ApiClientError
      ? startRun.error.message
      : cancelRun.error instanceof ApiClientError
        ? cancelRun.error.message
        : "";

  return (
    <div
      className={`cli-thread-view${compact ? " is-compact" : ""}`}
      aria-label="托管编码运行线程与验收闭环"
    >
      {/* 1. 极简顶栏：去内部协议词、去冗杂哈希，多轮轻量切换 */}
      <header className="cli-thread-header">
        <div className="cli-thread-badges">
          <strong className="cli-tool-title">{toolLabel(activeTurn.tool)}</strong>
          <span className={`cli-pill is-perm-${activeTurn.permissionMode}`}>
            {PERMISSION_LABEL[activeTurn.permissionMode]}
          </span>
          {activeTurn.model ? (
            <code className="cli-model-tag" title={sessionTooltipParts.join(" · ")}>
              {activeTurn.model}
            </code>
          ) : null}
          {activeTurn.resumeMode === "fallback_handoff" ? (
            <span
              className="cli-pill is-warn"
              title={activeTurn.resumeFallbackReason || "已附带上一轮摘要与交接简报开启新会话"}
            >
              简报接力
            </span>
          ) : activeTurn.resumeMode === "native" ? (
            <span className="cli-pill is-resume" title="复用当前外部会话 --resume">
              原生续聊
            </span>
          ) : null}
        </div>
        <div className="cli-header-right">
          {turns.length > 1 ? (
            <div className="cli-turn-tabs" role="tablist" aria-label="轮次切换">
              {turns.map((turn) => {
                const selected = turn.runId === activeTurn.runId;
                return (
                  <button
                    key={turn.runId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`cli-turn-tab is-${turn.status}${selected ? " is-active" : ""}`}
                    onClick={() => {
                      setSelectedRunId(turn.runId);
                      setShowRawLog(false);
                    }}
                  >
                    Turn {turn.turnIndex}
                    {turn.status === "failed"
                      ? " · 失败"
                      : turn.status === "running"
                        ? " · 运行中"
                        : ""}
                  </button>
                );
              })}
            </div>
          ) : null}
          <button
            type="button"
            className={`cli-view-switch${showRawLog ? " is-active" : ""}`}
            onClick={() => setShowRawLog((prev) => !prev)}
          >
            <Terminal size={11} />
            {showRawLog ? "返回轨迹" : "原始日志"}
          </button>
        </div>
      </header>

      {/* 2. 当前轮次任务与状态条 */}
      <div className="cli-turn-strip">
        <button
          type="button"
          className={`cli-turn-prompt-btn${promptExpanded ? " is-expanded" : ""}`}
          title={activeTurn.prompt}
          onClick={() => setPromptExpanded((prev) => !prev)}
        >
          {activeTurn.prompt}
        </button>
        <div className="cli-turn-strip-right">
          {isTurnRunning ? (
            <>
              <span className="cli-status-inline is-running">
                <Loader2 size={12} className="chat-step-spin" />
                运行中 {elapsedSec}s
                {narrative.stats.totalTools > 0 ? ` · ${narrative.stats.totalTools} 次工具` : ""}
              </span>
              <button
                type="button"
                className="workspace-cli-cancel-btn"
                disabled={cancelRun.isPending}
                onClick={() =>
                  cancelRun.mutate({
                    runId: activeTurn.runId,
                    workspaceId,
                    threadId: activeTurn.threadId,
                  })
                }
              >
                <Square size={10} />
                中止
              </button>
            </>
          ) : (
            <span className={`cli-status-inline is-${activeTurn.status}`}>
              {activeTurn.status === "succeeded" ? <CheckCircle2 size={12} /> : null}
              {activeTurn.status === "failed" ? <XCircle size={12} /> : null}
              {STATUS_LABEL[activeTurn.status]}
              {usageLine ? <small className="cli-usage-inline">{usageLine}</small> : null}
            </span>
          )}
        </div>
      </div>

      {/* 3. 核心内容区：叙事时间线 / 折叠过程 + 最终结论 + 错误重试 + 代码 Diff */}
      <div className="cli-thread-body">
        {showRawPanel ? (
          <div className="cli-raw-panel">
            {activeTurn.commandPreview ? (
              <code className="cli-raw-cmd" title={activeTurn.commandPreview}>
                {activeTurn.commandPreview}
              </code>
            ) : null}
            <pre ref={logRef} className="workspace-cli-log-pre">
              {activeTurn.output || (isTurnRunning ? "正在等待 CLI Agent 输出…" : "（无输出）")}
            </pre>
          </div>
        ) : isTurnRunning ? (
          <NarrativeRail
            blocks={narrative.blocks}
            activeCall={narrative.activeCall}
            running
            turnIndex={activeTurn.turnIndex}
          />
        ) : narrative.blocks.length > 0 ? (
          <div className={`cli-process-fold${processOpen ? " is-open" : ""}`}>
            <button
              type="button"
              className="cli-process-trigger"
              aria-expanded={processOpen}
              onClick={() =>
                setProcessOpenByRun((prev) => ({
                  ...prev,
                  [activeTurn.runId]: !processOpen,
                }))
              }
            >
              <span className="cli-process-trigger-left">
                <Sparkles size={12} className="cli-process-sparkle" />
                <span className="cli-process-lead">{processSummary.lead}</span>
                {processSummary.meta ? (
                  <span className="cli-process-meta">{processSummary.meta}</span>
                ) : null}
              </span>
              <span className="cli-process-caret">
                {processOpen ? "收起过程" : "展开过程"}
                {processOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
            </button>
            {processOpen ? (
              <div className="cli-process-body">
                <NarrativeRail
                  blocks={narrative.blocks}
                  activeCall={null}
                  running={false}
                  turnIndex={activeTurn.turnIndex}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {!isTurnRunning && activeTurn.finalSummary ? (
          <section className="cli-final-summary" aria-label="本轮产出方案与结论">
            <div className="cli-final-summary-head">
              <strong>
                {activeTurn.permissionMode === "plan" ? "本轮研发方案 / 结论" : "本轮结论"}
              </strong>
              <button type="button" className="cli-view-switch" onClick={() => void copySummary()}>
                {copiedSummary ? <Check size={11} /> : <Copy size={11} />}
                {copiedSummary ? "已复制" : "复制 Markdown"}
              </button>
            </div>
            <div className="cli-final-summary-md">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{activeTurn.finalSummary}</ReactMarkdown>
            </div>
          </section>
        ) : null}

        {!isTurnRunning &&
        (activeTurn.error ||
          (isViewingLatest && activeTurn.status === "failed" && !runningTurn)) ? (
          <div
            className="cli-error-panel"
            aria-label={
              isViewingLatest && activeTurn.status === "failed" && !runningTurn
                ? "切换 CLI 引擎重跑本轮"
                : undefined
            }
          >
            <p className="cli-inline-error" role="alert">
              {activeTurn.error || "当前引擎执行失败，可一键切换引擎重跑本轮任务。"}
            </p>
            {isViewingLatest && activeTurn.status === "failed" && !runningTurn ? (
              <div className="cli-retry-switch-controls">
                <select
                  aria-label="重试切换 CLI 引擎"
                  value={effectiveRetryTool}
                  disabled={startRun.isPending}
                  onChange={(event) => setRetryTool(event.target.value as ManagedCliTool)}
                >
                  {MANAGED_CLI_TOOL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}（{opt.summary}）
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="primary"
                  disabled={startRun.isPending}
                  onClick={() => void handleRetryWithTool()}
                >
                  <RefreshCw size={12} />
                  {startRun.isPending ? "重跑中…" : "用所选引擎重跑"}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {isViewingLatest && latestAcceptance && !runningTurn ? (
          <AcceptancePanel
            acceptance={latestAcceptance}
            workspaceId={workspaceId}
            permissionMode={latestTurn.permissionMode}
            runStatus={latestTurn.status}
            runId={latestTurn.runId}
            tool={latestTurn.tool}
            hasExternalSession={Boolean(latestTurn.externalSessionId)}
          />
        ) : null}
      </div>

      {/* 4. 底部操作栏：运行中静默收拢，结束后紧凑单行追问 */}
      {runningTurn ? (
        <footer className="cli-followup-quiet">
          <span>执行完成后可直接在同一会话继续追问或转入编码修改</span>
          {tokensLine ? <code>{tokensLine}</code> : null}
        </footer>
      ) : (
        <footer className="cli-followup-box" aria-label="多轮追问续聊">
          <div className="cli-followup-row">
            <input
              aria-label="多轮追问指令"
              value={followUpPrompt}
              disabled={startRun.isPending}
              placeholder={
                canNativeResume
                  ? "继续追问（复用当前会话 --resume），例如：按该方案开始编码实现"
                  : "新轮追问（附带上一轮摘要与交接简报），例如：补充单测"
              }
              onChange={(event) => setFollowUpPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !followUpDisabled) {
                  event.preventDefault();
                  void handleFollowUp();
                }
              }}
            />
            <select
              aria-label="追问权限档位"
              value={effectivePermission}
              disabled={startRun.isPending}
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
            <button
              type="button"
              className={effectivePermission === "auto" ? "danger" : "primary"}
              disabled={followUpDisabled}
              onClick={() => void handleFollowUp()}
            >
              <Send size={12} />
              {startRun.isPending ? "派发中…" : canNativeResume ? "继续追问" : "新轮追问"}
            </button>
          </div>
          {effectivePermission === "auto" ? (
            <p className="cli-auto-warning" role="status">
              <ShieldAlert size={13} />
              <span>
                高危提示：全自动高权限将跳过 CLI
                交互审批直接执行命令与修改，请确认在隔离分支内使用。
              </span>
            </p>
          ) : null}
          {actionError ? (
            <p className="cli-inline-error" role="alert">
              {actionError}
            </p>
          ) : null}
        </footer>
      )}
    </div>
  );
}
