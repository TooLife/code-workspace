import {
  Activity,
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
  onClose,
}: {
  open: boolean;
  sessionId: string;
  selectedRunId: string;
  liveRunId: string;
  focusMessageId: string;
  onSelectRunId: (runId: string) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<XRayTab>("tree");
  const [focusSeq, setFocusSeq] = useState<number | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [liveMeta, setLiveMeta] = useState<AgentXRayRunSummary | null>(null);
  const [liveEvents, setLiveEvents] = useState<AgentXRayEvent[]>([]);
  const [streamingLive, setStreamingLive] = useState(false);
  const [hydratedEvents, setHydratedEvents] = useState<Record<number, AgentXRayEvent>>({});
  const [loadingSeqs, setLoadingSeqs] = useState<Record<number, boolean>>({});

  const runsQuery = useAgentXRayRuns({ includeLegacy: true, enabled: open });
  const clearRuns = useClearAgentXRayRuns();

  const allRuns = runsQuery.data?.items ?? [];
  const effectiveRunId = useMemo(() => {
    if (selectedRunId) return selectedRunId;
    if (focusMessageId) {
      const msgMatch = allRuns.find((item) => item.messageId === focusMessageId);
      if (msgMatch) return msgMatch.runId;
    }
    if (liveRunId) return liveRunId;
    const sessionMatch = sessionId
      ? allRuns.find((item) => item.sessionId === sessionId)
      : undefined;
    return sessionMatch?.runId || allRuns[0]?.runId || "";
  }, [selectedRunId, focusMessageId, liveRunId, sessionId, allRuns]);

  const isViewingLiveRun = Boolean(
    open && effectiveRunId && (effectiveRunId === liveRunId || liveMeta?.status === "running"),
  );

  const detailQuery = useAgentXRayRun(effectiveRunId, {
    enabled: open && Boolean(effectiveRunId) && !isViewingLiveRun,
  });

  useEffect(() => {
    setHydratedEvents({});
    setLoadingSeqs({});
    setConfirmClear(false);
    setFocusSeq(null);
  }, [effectiveRunId]);

  useEffect(() => {
    if (!open || !effectiveRunId || effectiveRunId !== liveRunId) {
      setLiveMeta(null);
      setLiveEvents([]);
      setStreamingLive(false);
      return;
    }
    const controller = new AbortController();
    setStreamingLive(true);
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

  const activeRun =
    (effectiveRunId === liveRunId ? liveMeta : null) ||
    detailQuery.data?.run ||
    allRuns.find((item) => item.runId === effectiveRunId) ||
    null;

  const guardrailCount = mergedEvents.filter((ev) => ev.kind === "guardrail_event").length;
  const ledgerCount = mergedEvents.filter((ev) => ev.kind === "evidence_ledger").length;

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

  return (
    <aside
      className={"xray-drawer" + (fullscreen ? " is-fullscreen" : "")}
      aria-label="Agent 全量透视台"
    >
      <header className="xray-header">
        <div className="xray-header-title">
          <Activity size={15} />
          <strong>Agent 全量透视台</strong>
          <span className="xray-zero-pill">0 隐藏 · 0 过滤</span>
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
                    onSelectRunId("");
                  },
                });
              }}
            >
              确认清空本机透视缓存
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
        <label className="xray-run-select-label">
          <span>运行档案</span>
          <select
            aria-label="选择 Agent 运行档案"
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
        </label>
        {runsQuery.data?.maxRuns ? (
          <span className="xray-meta-inline">本机保留上限 {runsQuery.data.maxRuns} 条</span>
        ) : null}
      </div>

      {activeRun ? (
        <div className="xray-kpi-strip">
          <div className="xray-kpi-item">
            <span>状态</span>
            <strong>{activeRun.status}</strong>
          </div>
          <div className="xray-kpi-item">
            <span>模型</span>
            <strong>{activeRun.model || "unknown"}</strong>
          </div>
          <div className="xray-kpi-item">
            <span>LLM 轮次</span>
            <strong>{activeRun.stats.llmCalls}</strong>
          </div>
          <div className="xray-kpi-item">
            <span>工具调用</span>
            <strong>{activeRun.stats.toolCalls}</strong>
          </div>
          <div className="xray-kpi-item">
            <span>护栏触发</span>
            <strong>{activeRun.stats.guardrails}</strong>
          </div>
          <div className="xray-kpi-item">
            <span>总事件 / 体积</span>
            <strong>
              {mergedEvents.length} 条 · {formatBytes(activeRun.totalBytes)}
            </strong>
          </div>
        </div>
      ) : null}

      <div className="xray-tabs" role="tablist" aria-label="透视台视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "tree"}
          className={tab === "tree" ? "active" : undefined}
          onClick={() => setTab("tree")}
        >
          执行树 (Tree)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "flow"}
          className={tab === "flow" ? "active" : undefined}
          onClick={() => setTab("flow")}
        >
          流程图 (Flow)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "wire"}
          className={tab === "wire" ? "active" : undefined}
          onClick={() => setTab("wire")}
        >
          逐轮 LLM 原始报文 (Wire)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "raw"}
          className={tab === "raw" ? "active" : undefined}
          onClick={() => setTab("raw")}
        >
          全量事件流 ({mergedEvents.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "guardrails"}
          className={tab === "guardrails" ? "active" : undefined}
          onClick={() => setTab("guardrails")}
        >
          护栏与账本 ({guardrailCount}
          {ledgerCount > 0 ? ` · ${ledgerCount}账本` : ""})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "concepts"}
          className={tab === "concepts" ? "active" : undefined}
          onClick={() => setTab("concepts")}
        >
          知识图谱 ({conceptSummary.litCount}/{conceptSummary.totalCount})
        </button>
      </div>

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
            run={activeRun}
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
