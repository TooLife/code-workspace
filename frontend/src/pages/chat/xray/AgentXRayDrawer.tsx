import {
  Activity,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import {
  agentXRayRawUrl,
  fetchAgentXRayEvent,
  streamAgentXRayRun,
  useAgentXRayRun,
  useAgentXRayRuns,
  useClearAgentXRayRuns,
  type AgentXRayEvent,
  type AgentXRayRunSummary,
} from "../../../api/xray.ts";
import { analyzeRunConcepts } from "../../../lib/agent-xray-concepts.ts";
import { XRayConceptMap } from "./XRayConceptBadge.tsx";
import { XRayExecutionTree } from "./XRayExecutionTree.tsx";
import { XRayFlowchart } from "./XRayFlowchart.tsx";
import { XRayGuardrailsView } from "./XRayGuardrailsView.tsx";
import { XRayRawStream } from "./XRayRawStream.tsx";
import { XRayWireInspector } from "./XRayWireInspector.tsx";

type XRayTab = "tree" | "flow" | "wire" | "raw" | "guardrails" | "concepts";

const XRAY_WIDTH_STORAGE_KEY = "cwm.chat.xray.width";
const XRAY_DEFAULT_WIDTH = 560;
const XRAY_MIN_WIDTH = 360;
const XRAY_CHAT_MIN_PANE_WIDTH = 280;

function computeMaxXRayWidth(containerWidth?: number): number {
  const viewportWidth =
    typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const available =
    containerWidth && containerWidth > 0 ? Math.min(containerWidth, viewportWidth) : viewportWidth;
  return Math.max(
    XRAY_MIN_WIDTH,
    Math.min(Math.round(available * 0.8), available - XRAY_CHAT_MIN_PANE_WIDTH),
  );
}

function clampXRayWidth(width: number, containerWidth?: number): number {
  const max = computeMaxXRayWidth(containerWidth);
  return Math.round(Math.min(max, Math.max(XRAY_MIN_WIDTH, width)));
}

function readInitialXRayWidth(): number {
  const fallback = clampXRayWidth(XRAY_DEFAULT_WIDTH);
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(XRAY_WIDTH_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return clampXRayWidth(parsed);
  } catch {
    return fallback;
  }
}

function persistXRayWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(XRAY_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // ignore storage quota / private mode errors
  }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRunOptionLabel(run: AgentXRayRunSummary): string {
  const time = new Date(run.startedAt);
  const clock = Number.isNaN(time.getTime()) ? "" : time.toLocaleString("zh-CN", { hour12: false });
  const prefix =
    run.source === "legacy_trace"
      ? `[旧Trace/${run.skillId || "trace"}]`
      : run.skillId
        ? `[/${run.skillId}]`
        : `[${run.kind}]`;
  const prompt = (run.userPrompt || "无标题").replace(/\s+/g, " ").slice(0, 34);
  return `${prefix} ${prompt} (${run.eventCount}条 · ${clock})`;
}

export function AgentXRayDrawer({
  open,
  sessionId,
  selectedRunId,
  liveRunId,
  focusMessageId,
  onSelectRunId,
  onClearLiveRun,
  onClose,
}: {
  open: boolean;
  sessionId: string;
  selectedRunId: string;
  liveRunId: string;
  focusMessageId: string;
  onSelectRunId: (runId: string) => void;
  onClearLiveRun?: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<XRayTab>("tree");
  const [focusSeq, setFocusSeq] = useState<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState<number>(readInitialXRayWidth);
  const [resizing, setResizing] = useState(false);
  const drawerRef = useRef<HTMLElement | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [archOpen, setArchOpen] = useState(false);
  const [liveMeta, setLiveMeta] = useState<AgentXRayRunSummary | null>(null);
  const [liveEvents, setLiveEvents] = useState<AgentXRayEvent[]>([]);
  const [streamingLive, setStreamingLive] = useState(false);
  const [liveStreamFailed, setLiveStreamFailed] = useState(false);
  const [hydratedEvents, setHydratedEvents] = useState<Record<number, AgentXRayEvent>>({});
  const [loadingSeqs, setLoadingSeqs] = useState<Record<number, boolean>>({});

  const runsQuery = useAgentXRayRuns({ includeLegacy: true, enabled: open });
  const clearRuns = useClearAgentXRayRuns();

  const allRuns = runsQuery.data?.items ?? [];
  const effectiveRunId = useMemo(() => {
    if (selectedRunId) return selectedRunId;
    if (focusMessageId) {
      const primaryMatch = allRuns.find(
        (item) => item.messageId === focusMessageId && item.kind !== "action",
      );
      if (primaryMatch) return primaryMatch.runId;
      const anyMatch = allRuns.find((item) => item.messageId === focusMessageId);
      if (anyMatch) return anyMatch.runId;
    }
    if (liveRunId) return liveRunId;
    const sessionMatch = sessionId
      ? allRuns.find((item) => item.sessionId === sessionId)
      : undefined;
    return sessionMatch?.runId || allRuns[0]?.runId || "";
  }, [selectedRunId, focusMessageId, liveRunId, sessionId, allRuns]);

  const isViewingLiveRun = Boolean(
    open &&
    effectiveRunId &&
    !liveStreamFailed &&
    (effectiveRunId === liveRunId || liveMeta?.status === "running"),
  );

  const detailQuery = useAgentXRayRun(effectiveRunId, {
    enabled: open && Boolean(effectiveRunId) && !isViewingLiveRun,
  });

  useEffect(() => {
    setHydratedEvents({});
    setLoadingSeqs({});
    setConfirmClear(false);
    setFocusSeq(null);
    setLiveStreamFailed(false);
  }, [effectiveRunId]);

  useEffect(() => {
    if (!open || !effectiveRunId || effectiveRunId !== liveRunId) {
      setLiveMeta(null);
      setLiveEvents([]);
      setStreamingLive(false);
      setLiveStreamFailed(false);
      return;
    }
    const controller = new AbortController();
    setStreamingLive(true);
    setLiveStreamFailed(false);
    setLiveEvents([]);
    void streamAgentXRayRun(
      effectiveRunId,
      {
        onMeta: (run) => setLiveMeta(run),
        onEvent: (event) => {
          setLiveEvents((prev) =>
            prev.some((item) => item.seq === event.seq) ? prev : [...prev, event],
          );
        },
        onDone: (run) => {
          setLiveMeta(run);
          setStreamingLive(false);
          void runsQuery.refetch();
        },
      },
      controller.signal,
    ).catch(() => {
      if (!controller.signal.aborted) {
        setLiveStreamFailed(true);
      }
      setStreamingLive(false);
    });
    return () => {
      controller.abort();
    };
  }, [open, effectiveRunId, liveRunId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    const handleViewportResize = () => {
      const parentWidth = drawerRef.current?.parentElement?.getBoundingClientRect().width;
      setDrawerWidth((prev) => clampXRayWidth(prev, parentWidth));
    };
    window.addEventListener("resize", handleViewportResize);
    return () => {
      window.removeEventListener("resize", handleViewportResize);
      cleanupDragRef.current?.();
      cleanupDragRef.current = null;
    };
  }, []);

  const baseEvents = useMemo(
    () =>
      !open
        ? []
        : effectiveRunId === liveRunId && liveEvents.length > 0
          ? liveEvents
          : (detailQuery.data?.events ?? []),
    [open, effectiveRunId, liveRunId, liveEvents, detailQuery.data?.events],
  );
  const mergedEvents = useMemo(
    () => baseEvents.map((ev) => hydratedEvents[ev.seq] ?? ev),
    [baseEvents, hydratedEvents],
  );
  const conceptSummary = useMemo(() => analyzeRunConcepts(mergedEvents), [mergedEvents]);

  if (!open) return null;

  const baseActiveRun =
    (effectiveRunId === liveRunId && !liveStreamFailed ? liveMeta : null) ||
    detailQuery.data?.run ||
    allRuns.find((item) => item.runId === effectiveRunId) ||
    null;

  const activeRun =
    baseActiveRun && streamingLive && liveEvents.length > 0
      ? {
          ...baseActiveRun,
          stats: {
            ...baseActiveRun.stats,
            llmCalls: Math.max(
              baseActiveRun.stats.llmCalls,
              mergedEvents.filter((ev) => ev.kind === "llm_response").length,
            ),
            toolCalls: Math.max(
              baseActiveRun.stats.toolCalls,
              mergedEvents.filter((ev) => ev.kind === "tool_execution").length,
            ),
            guardrails: Math.max(
              baseActiveRun.stats.guardrails,
              mergedEvents.filter((ev) => ev.kind === "guardrail_event").length,
            ),
          },
        }
      : baseActiveRun;

  const guardrailCount = mergedEvents.filter((ev) => ev.kind === "guardrail_event").length;
  const ledgerCount = mergedEvents.filter((ev) => ev.kind === "evidence_ledger").length;
  const checkpointCount = mergedEvents.filter((ev) => ev.kind === "graph_checkpoint").length;
  const reflectionCount = mergedEvents.filter((ev) => ev.kind === "reflection_eval").length;
  const activeArchItems = conceptSummary.architectureStack.filter((item) => item.active);
  const runStatusTone =
    activeRun?.status === "failed"
      ? "failed"
      : activeRun?.status === "running" || streamingLive
        ? "running"
        : "ok";
  const runEndEvent = [...mergedEvents].reverse().find((ev) => ev.kind === "run_end") ?? null;
  const runErrorDetail =
    runEndEvent?.data.errorDetail && typeof runEndEvent.data.errorDetail === "object"
      ? (runEndEvent.data.errorDetail as Record<string, unknown>)
      : null;
  const runErrorText =
    activeRun?.error || (typeof runEndEvent?.data.error === "string" ? runEndEvent.data.error : "");

  function jumpToRawSeq(seq: number) {
    setFocusSeq(seq);
    setTab("raw");
  }

  const sessionRuns = sessionId
    ? allRuns.filter((item) => item.source === "recorder" && item.sessionId === sessionId)
    : [];
  const otherRecorderRuns = allRuns.filter(
    (item) => item.source === "recorder" && (!sessionId || item.sessionId !== sessionId),
  );
  const legacyRuns = allRuns.filter((item) => item.source === "legacy_trace");

  async function handleLoadFullEvent(seq: number) {
    if (!effectiveRunId || loadingSeqs[seq]) return;
    setLoadingSeqs((prev) => ({ ...prev, [seq]: true }));
    try {
      const full = await fetchAgentXRayEvent(effectiveRunId, seq);
      setHydratedEvents((prev) => ({ ...prev, [seq]: full }));
    } finally {
      setLoadingSeqs((prev) => ({ ...prev, [seq]: false }));
    }
  }

  function beginResize(startX: number) {
    if (fullscreen) return;
    cleanupDragRef.current?.();

    const measuredWidth = drawerRef.current?.getBoundingClientRect().width ?? 0;
    const startWidth = measuredWidth > 0 ? measuredWidth : drawerWidth;
    const parentWidth = drawerRef.current?.parentElement?.getBoundingClientRect().width;
    let latestWidth = startWidth;

    setResizing(true);
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const updateWidthFromClientX = (clientX: number) => {
      const next = clampXRayWidth(startWidth + (startX - clientX), parentWidth);
      latestWidth = next;
      setDrawerWidth(next);
    };

    const handleMouseMove = (moveEvent: MouseEvent) => {
      updateWidthFromClientX(moveEvent.clientX);
    };

    const handleTouchMove = (touchEvent: TouchEvent) => {
      const touch = touchEvent.touches[0];
      if (touch) updateWidthFromClientX(touch.clientX);
    };

    const detach = () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", finish);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", finish);
      window.removeEventListener("touchcancel", finish);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
    };

    const finish = () => {
      detach();
      cleanupDragRef.current = null;
      setResizing(false);
      persistXRayWidth(latestWidth);
    };

    cleanupDragRef.current = detach;
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", finish);
    window.addEventListener("touchmove", handleTouchMove, { passive: true });
    window.addEventListener("touchend", finish);
    window.addEventListener("touchcancel", finish);
  }

  function handleResizeMouseDown(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || fullscreen) return;
    event.preventDefault();
    beginResize(event.clientX);
  }

  function handleResizeTouchStart(event: ReactTouchEvent<HTMLDivElement>) {
    if (fullscreen) return;
    const touch = event.touches[0];
    if (!touch) return;
    beginResize(touch.clientX);
  }

  function handleResetWidth() {
    const parentWidth = drawerRef.current?.parentElement?.getBoundingClientRect().width;
    const next = clampXRayWidth(XRAY_DEFAULT_WIDTH, parentWidth);
    setDrawerWidth(next);
    persistXRayWidth(next);
  }

  function handleResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const parentWidth = drawerRef.current?.parentElement?.getBoundingClientRect().width;
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = clampXRayWidth(drawerWidth + 24, parentWidth);
    else if (event.key === "ArrowRight") next = clampXRayWidth(drawerWidth - 24, parentWidth);
    else if (event.key === "Home") next = XRAY_MIN_WIDTH;
    else if (event.key === "End") next = computeMaxXRayWidth(parentWidth);
    else if (event.key === "Enter" || event.key === "0") {
      next = clampXRayWidth(XRAY_DEFAULT_WIDTH, parentWidth);
    }
    if (next === null) return;
    event.preventDefault();
    setDrawerWidth(next);
    persistXRayWidth(next);
  }

  const maxDrawerWidth = computeMaxXRayWidth(
    drawerRef.current?.parentElement?.getBoundingClientRect().width,
  );

  return (
    <aside
      ref={drawerRef}
      className={
        "xray-drawer" + (fullscreen ? " is-fullscreen" : "") + (resizing ? " is-resizing" : "")
      }
      style={!fullscreen ? { width: `${drawerWidth}px` } : undefined}
      aria-label="Agent 全量透视台"
    >
      {!fullscreen ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="左右拖动调整透视台宽度"
          aria-valuemin={XRAY_MIN_WIDTH}
          aria-valuemax={maxDrawerWidth}
          aria-valuenow={Math.round(drawerWidth)}
          tabIndex={0}
          title="左右拖动调整宽度，双击恢复默认"
          className={"xray-resize-handle" + (resizing ? " is-dragging" : "")}
          onMouseDown={handleResizeMouseDown}
          onTouchStart={handleResizeTouchStart}
          onDoubleClick={handleResetWidth}
          onKeyDown={handleResizeKeyDown}
        />
      ) : null}
      <div className="xray-top">
        <header className="xray-header">
          <div className="xray-header-title">
            <Activity size={14} />
            <strong>透视台</strong>
            {streamingLive ? (
              <span className="xray-live-pill">
                <Loader2 size={11} className="chat-step-spin" />
                实时录制中
              </span>
            ) : null}
          </div>
          <div className="xray-header-actions">
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="刷新透视档案"
              title="刷新"
              onClick={() => {
                void runsQuery.refetch();
                void detailQuery.refetch();
              }}
            >
              <RefreshCw size={14} />
            </button>
            {effectiveRunId ? (
              <a
                className="chat-icon-btn"
                href={agentXRayRawUrl(effectiveRunId, true)}
                download
                aria-label="下载原始 JSONL 日志"
                title="下载原始 .jsonl"
              >
                <Download size={14} />
              </a>
            ) : null}
            {confirmClear ? (
              <button
                type="button"
                className="xray-mini-btn is-danger"
                disabled={clearRuns.isPending}
                onClick={() => {
                  clearRuns.mutate(undefined, {
                    onSuccess: () => {
                      setConfirmClear(false);
                      setLiveMeta(null);
                      setLiveEvents([]);
                      onClearLiveRun?.();
                      onSelectRunId("");
                    },
                  });
                }}
              >
                确认清空缓存
              </button>
            ) : (
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="清空本机透视缓存"
                title="清空本机透视缓存（保留旧审查 Trace）"
                onClick={() => setConfirmClear(true)}
              >
                <Trash2 size={14} />
              </button>
            )}
            <button
              type="button"
              className="chat-icon-btn"
              aria-label={fullscreen ? "退出全屏透视台" : "全屏展开透视台"}
              title={fullscreen ? "恢复侧栏" : "全屏展开"}
              onClick={() => setFullscreen((v) => !v)}
            >
              {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="关闭透视台"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="xray-run-selector-bar">
          <select
            aria-label="选择 Agent 运行档案"
            title={
              runsQuery.data?.maxRuns
                ? `切换本机运行档案（保留上限 ${runsQuery.data.maxRuns} 条）`
                : "切换本机运行档案"
            }
            value={effectiveRunId}
            onChange={(event) => onSelectRunId(event.target.value)}
          >
            {allRuns.length === 0 ? (
              <option value="">暂无运行档案（发一条对话即可录制）</option>
            ) : null}
            {sessionRuns.length > 0 ? (
              <optgroup label={`当前对话档案 (${sessionRuns.length})`}>
                {sessionRuns.map((item) => (
                  <option key={item.runId} value={item.runId}>
                    {formatRunOptionLabel(item)}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {otherRecorderRuns.length > 0 ? (
              <optgroup label={`本机其他对话档案 (${otherRecorderRuns.length})`}>
                {otherRecorderRuns.map((item) => (
                  <option key={item.runId} value={item.runId}>
                    {formatRunOptionLabel(item)}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {legacyRuns.length > 0 ? (
              <optgroup label={`本机历史旧 Trace (${legacyRuns.length})`}>
                {legacyRuns.map((item) => (
                  <option key={item.runId} value={item.runId}>
                    {formatRunOptionLabel(item)}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </div>

        {activeRun ? (
          <div className="xray-telemetry-strip" aria-label="运行遥测摘要">
            <div className="xray-telemetry-metrics">
              <span className={`xray-telemetry-status is-${runStatusTone}`}>
                <span className={`xray-status-dot is-${runStatusTone}`} aria-hidden="true" />
                {activeRun.status}
              </span>
              <span className="xray-telemetry-sep" aria-hidden="true">
                ·
              </span>
              <code
                className="xray-telemetry-model"
                title={`执行模型：${activeRun.model || "unknown"}`}
              >
                {activeRun.model || "unknown"}
              </code>
              <span className="xray-telemetry-sep" aria-hidden="true">
                ·
              </span>
              <span>{activeRun.stats.llmCalls} LLM</span>
              <span className="xray-telemetry-sep" aria-hidden="true">
                ·
              </span>
              <span>{activeRun.stats.toolCalls} 工具</span>
              {activeRun.stats.guardrails > 0 ? (
                <>
                  <span className="xray-telemetry-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="is-warn">{activeRun.stats.guardrails} 护栏</span>
                </>
              ) : null}
              <span className="xray-telemetry-sep" aria-hidden="true">
                ·
              </span>
              <span>
                {mergedEvents.length} 事件 ({formatBytes(activeRun.totalBytes)})
              </span>
            </div>

            {activeArchItems.length > 0 ? (
              <button
                type="button"
                className={"xray-arch-toggle" + (archOpen ? " is-open" : "")}
                aria-expanded={archOpen}
                aria-label="展开或收起本轮用到的 Agent 架构与技术标签"
                title={`本轮激活 ${activeArchItems.length}/${conceptSummary.architectureStack.length} 项架构技术：${activeArchItems.map((item) => item.label).join("、")}`}
                onClick={() => setArchOpen((v) => !v)}
              >
                <span>
                  架构 {activeArchItems.length}/{conceptSummary.architectureStack.length}
                </span>
                {archOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              </button>
            ) : null}
          </div>
        ) : null}

        {archOpen && activeArchItems.length > 0 ? (
          <div className="xray-arch-strip" aria-label="本轮用到的 Agent 架构与技术标签">
            {activeArchItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="xray-arch-pill"
                title={`${item.detail}（点击打开知识图谱学习原理与源码）`}
                onClick={() => setTab("concepts")}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}

        <div className="xray-tabs-wrap">
          <div className="xray-tabs" role="tablist" aria-label="透视台视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "tree"}
              className={tab === "tree" ? "active" : undefined}
              title="调用执行树 (Tree)"
              onClick={() => setTab("tree")}
            >
              <span>执行树</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "flow"}
              className={tab === "flow" ? "active" : undefined}
              title="全链路执行流程图 (Flow)"
              onClick={() => setTab("flow")}
            >
              <span>流程图</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "wire"}
              className={tab === "wire" ? "active" : undefined}
              title="逐轮 LLM 原始报文 (Wire)"
              onClick={() => setTab("wire")}
            >
              <span>原始报文</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "raw"}
              className={tab === "raw" ? "active" : undefined}
              title="全量事件流（0 隐藏 · 0 过滤）"
              onClick={() => setTab("raw")}
            >
              <span>事件流</span>
              <small>{mergedEvents.length}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "guardrails"}
              className={tab === "guardrails" ? "active" : undefined}
              title={`护栏与账本（${guardrailCount} 护栏 · ${ledgerCount} 账本 · ${checkpointCount} 检查点 · ${reflectionCount} 反思）`}
              onClick={() => setTab("guardrails")}
            >
              <span>护栏·账本</span>
              {guardrailCount > 0 ? <small className="is-warn">{guardrailCount}</small> : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "concepts"}
              className={tab === "concepts" ? "active" : undefined}
              title="AI Agent 8 层专业知识图谱与学习指南"
              onClick={() => setTab("concepts")}
            >
              <span>图谱</span>
              <small>
                {conceptSummary.litCount}/{conceptSummary.totalCount}
              </small>
            </button>
          </div>
        </div>
      </div>

      {activeRun && (activeRun.status === "failed" || runErrorText) ? (
        <div className="xray-error-banner" role="alert" aria-label="失败诊断">
          <div className="xray-error-banner-head">
            <strong>运行失败诊断</strong>
            {runEndEvent ? (
              <button
                type="button"
                className="xray-error-jump"
                onClick={() => jumpToRawSeq(runEndEvent.seq)}
              >
                定位失败事件 (#{runEndEvent.seq})
              </button>
            ) : null}
          </div>
          <p className="xray-error-message">{runErrorText || "未知异常（请查看末尾事件）"}</p>
          {runErrorDetail ? (
            <div className="xray-error-meta">
              {typeof runErrorDetail.stage === "string" ? (
                <code>阶段: {runErrorDetail.stage}</code>
              ) : null}
              {typeof runErrorDetail.method === "string" &&
              typeof runErrorDetail.endpoint === "string" ? (
                <code>
                  {runErrorDetail.method} {runErrorDetail.endpoint}
                  {typeof runErrorDetail.httpStatus === "number"
                    ? ` → HTTP ${runErrorDetail.httpStatus}`
                    : ""}
                </code>
              ) : null}
              {Array.isArray(runErrorDetail.actionCardIntents) &&
              runErrorDetail.actionCardIntents.length > 0 ? (
                <code>卡片意图: {runErrorDetail.actionCardIntents.map(String).join(", ")}</code>
              ) : null}
            </div>
          ) : null}
          {runErrorDetail?.responseBody !== undefined ? (
            <details className="xray-error-raw">
              <summary>展开原始错误响应体</summary>
              <pre>{JSON.stringify(runErrorDetail.responseBody, null, 2)}</pre>
            </details>
          ) : typeof runErrorDetail?.stack === "string" && runErrorDetail.stack ? (
            <details className="xray-error-raw">
              <summary>展开异常调用栈</summary>
              <pre>{runErrorDetail.stack}</pre>
            </details>
          ) : null}
        </div>
      ) : null}

      <div className="xray-body">
        {detailQuery.isLoading && !isViewingLiveRun ? (
          <div className="xray-empty">
            <Loader2 size={15} className="chat-step-spin" /> 正在加载完整透视档案…
          </div>
        ) : !effectiveRunId ? (
          <div className="xray-empty">
            还没有可查看的运行档案。发送一条消息后，这里将实时呈现全部原始请求、思考、工具返回值与护栏事件。
          </div>
        ) : tab === "tree" ? (
          <XRayExecutionTree events={mergedEvents} onJumpToSeq={jumpToRawSeq} />
        ) : tab === "flow" ? (
          <XRayFlowchart events={mergedEvents} run={activeRun} onJumpToSeq={jumpToRawSeq} />
        ) : tab === "wire" ? (
          <XRayWireInspector
            events={mergedEvents}
            loadingSeqs={loadingSeqs}
            onLoadFullEvent={(seq) => void handleLoadFullEvent(seq)}
          />
        ) : tab === "raw" ? (
          <XRayRawStream
            events={mergedEvents}
            loadingSeqs={loadingSeqs}
            focusSeq={focusSeq}
            onLoadFullEvent={(seq) => void handleLoadFullEvent(seq)}
          />
        ) : tab === "guardrails" ? (
          <XRayGuardrailsView events={mergedEvents} onJumpToSeq={jumpToRawSeq} />
        ) : (
          <XRayConceptMap events={mergedEvents} onJumpToSeq={jumpToRawSeq} />
        )}
      </div>
    </aside>
  );
}
