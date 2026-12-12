import { Check, ChevronDown, ChevronRight, Copy, GitMerge, Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentXRayEvent, AgentXRayEventKind, AgentXRayRunSummary } from "../../../api/xray.ts";
import { XRayConceptInlineBadges } from "./XRayConceptBadge.tsx";
import { XRayFlowchart } from "./XRayFlowchart.tsx";
import { XRayJsonTree, XRaySourceBadge } from "./XRayJsonTree.tsx";

const KIND_LABELS: Record<AgentXRayEventKind, string> = {
  run_start: "run_start",
  context_assembled: "context_assembled",
  agent_start: "agent_start",
  llm_request: "llm_request",
  llm_response: "llm_response",
  tool_execution: "tool_execution",
  guardrail_event: "guardrail_event",
  budget_tick: "budget_tick",
  subagent_lifecycle: "subagent_lifecycle",
  evidence_ledger: "evidence_ledger",
  action_execution: "action_execution",
  run_end: "run_end",
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toTimeString().slice(0, 8) + "." + String(date.getMilliseconds()).padStart(3, "0");
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="xray-mini-btn"
      onClick={(event) => {
        event.stopPropagation();
        if (!navigator.clipboard?.writeText) return;
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? "已复制" : "复制原文"}</span>
    </button>
  );
}

export function XRayRawStream({
  events,
  run,
  loadingSeqs,
  focusSeq,
  onLoadFullEvent,
}: {
  events: AgentXRayEvent[];
  run?: AgentXRayRunSummary | null;
  loadingSeqs: Record<number, boolean>;
  focusSeq?: number | null;
  onLoadFullEvent: (seq: number) => void;
}) {
  const [search, setSearch] = useState("");
  const [highlightKind, setHighlightKind] = useState<AgentXRayEventKind | "">("");
  const [expandAll, setExpandAll] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [showFlowchart, setShowFlowchart] = useState(true);
  const rowRefs = useRef<Record<number, HTMLElement | null>>({});

  useEffect(() => {
    if (!focusSeq) return;
    setExpanded((prev) => ({ ...prev, [focusSeq]: true }));
    const target = events.find((item) => item.seq === focusSeq);
    if (target?.deferred && !loadingSeqs[focusSeq]) {
      onLoadFullEvent(focusSeq);
    }
    window.setTimeout(() => {
      rowRefs.current[focusSeq]?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }, 30);
  }, [focusSeq]);

  const isRunCompleted = useMemo(() => {
    if (!events.length) return false;
    if (run && run.status !== "running") return true;
    return events.some((item) => item.kind === "run_end");
  }, [events, run]);

  const kindCounts = useMemo(() => {
    const map = new Map<AgentXRayEventKind, number>();
    for (const item of events) {
      map.set(item.kind, (map.get(item.kind) ?? 0) + 1);
    }
    return [...map.entries()];
  }, [events]);

  const query = search.trim().toLowerCase();
  const matchedSeqs = useMemo(() => {
    const set = new Set<number>();
    if (!query && !highlightKind) return set;
    for (const ev of events) {
      const kindHit = !highlightKind || ev.kind === highlightKind;
      const textHit =
        !query ||
        ev.title.toLowerCase().includes(query) ||
        ev.agentId.toLowerCase().includes(query) ||
        ev.kind.toLowerCase().includes(query) ||
        (ev.source?.file || "").toLowerCase().includes(query) ||
        (ev.source?.fn || "").toLowerCase().includes(query) ||
        JSON.stringify(ev.data).toLowerCase().includes(query);
      if (kindHit && textHit) set.add(ev.seq);
    }
    return set;
  }, [events, query, highlightKind]);

  function scrollToSeq(seq: number) {
    setExpanded((prev) => ({ ...prev, [seq]: true }));
    const target = events.find((item) => item.seq === seq);
    if (target?.deferred && !loadingSeqs[seq]) {
      onLoadFullEvent(seq);
    }
    window.setTimeout(() => {
      rowRefs.current[seq]?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }, 20);
  }

  return (
    <div className="xray-raw-wrap">
      {isRunCompleted ? (
        <div className="xray-raw-flow-section">
          <div className="xray-raw-flow-toggle-bar">
            <button
              type="button"
              className="xray-mini-btn is-primary"
              aria-expanded={showFlowchart}
              onClick={() => setShowFlowchart((v) => !v)}
            >
              <GitMerge size={11} />
              <span>{showFlowchart ? "收起全链路流程图" : "展开全链路流程图"}</span>
            </button>
            <span className="xray-meta-inline">
              本次运行已完成，已自动串联全部 {events.length} 条事件（点击节点可定位下方事件）
            </span>
          </div>
          {showFlowchart ? (
            <XRayFlowchart events={events} run={run} compact onJumpToSeq={scrollToSeq} />
          ) : null}
        </div>
      ) : null}

      <div className="xray-raw-toolbar">
        <div className="xray-search-box">
          <Search size={13} />
          <input
            aria-label="在全量事件流中高亮搜索"
            placeholder="搜索关键字 / 源码文件 / 函数名（0 过滤，不会隐藏任何事件）…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {(query || highlightKind) && matchedSeqs.size > 0 ? (
            <button
              type="button"
              className="xray-mini-btn"
              onClick={() => {
                const first = [...matchedSeqs][0];
                if (first !== undefined) scrollToSeq(first);
              }}
            >
              命中 {matchedSeqs.size} 条 · 定位首条
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="xray-mini-btn"
          onClick={() => {
            setExpandAll((prev) => !prev);
            setExpanded({});
          }}
        >
          {expandAll ? "全部收起" : "全部展开"}
        </button>
      </div>

      <div className="xray-kind-chips" aria-label="事件类型计数（仅高亮定位，不隐藏其他事件）">
        <button
          type="button"
          className={"xray-kind-chip" + (!highlightKind ? " is-active" : "")}
          onClick={() => setHighlightKind("")}
        >
          全部 <strong>{events.length}</strong>
        </button>
        {kindCounts.map(([kind, count]) => (
          <button
            key={kind}
            type="button"
            className={"xray-kind-chip" + (highlightKind === kind ? " is-active" : "")}
            onClick={() => {
              const next = highlightKind === kind ? "" : kind;
              setHighlightKind(next);
              if (next) {
                const first = events.find((item) => item.kind === next);
                if (first) scrollToSeq(first.seq);
              }
            }}
          >
            <span>{KIND_LABELS[kind] || kind}</span>
            <strong>{count}</strong>
          </button>
        ))}
      </div>

      {events.length === 0 ? (
        <div className="xray-empty">当前档案暂无事件。</div>
      ) : (
        <div className="xray-raw-list" role="list" aria-label="0 隐藏全量事件流">
          {events.map((ev) => {
            const isOpen = expandAll ? expanded[ev.seq] !== false : Boolean(expanded[ev.seq]);
            const isHit = matchedSeqs.has(ev.seq) || focusSeq === ev.seq;
            const isDimmed = (Boolean(query) || Boolean(highlightKind)) && !isHit;
            const isTruncatedTool =
              ev.kind === "tool_execution" &&
              !ev.deferred &&
              ev.data.truncated === true &&
              typeof ev.data.modelVisibleContent === "string";

            return (
              <article
                key={ev.seq}
                ref={(node) => {
                  rowRefs.current[ev.seq] = node;
                }}
                role="listitem"
                className={
                  "xray-raw-row" +
                  (isHit ? " is-hit" : "") +
                  (isDimmed ? " is-dimmed" : "") +
                  (ev.kind === "guardrail_event" ? " is-guardrail" : "")
                }
              >
                <button
                  type="button"
                  className="xray-raw-row-head"
                  aria-expanded={isOpen}
                  onClick={() => {
                    const nextOpen = !isOpen;
                    setExpanded((prev) => ({ ...prev, [ev.seq]: nextOpen }));
                    if (nextOpen && ev.deferred && !loadingSeqs[ev.seq]) {
                      onLoadFullEvent(ev.seq);
                    }
                  }}
                >
                  <span className="xray-raw-row-left">
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <code className="xray-seq">#{String(ev.seq).padStart(3, "0")}</code>
                    <span className="xray-time">{formatTime(ev.ts)}</span>
                    <span className={`xray-tag is-${ev.kind}`}>{ev.kind}</span>
                    <span className="xray-badge">{ev.agentId}</span>
                    {ev.wave !== undefined ? <span className="xray-badge">W{ev.wave}</span> : null}
                    {ev.round !== undefined ? (
                      <span className="xray-badge">R{ev.round}</span>
                    ) : null}
                    <span className="xray-raw-title">{ev.title}</span>
                    {ev.source ? <XRaySourceBadge source={ev.source} compact /> : null}
                  </span>
                  <span className="xray-meta-inline">
                    {ev.durationMs !== undefined ? `${ev.durationMs}ms · ` : ""}
                    {formatBytes(ev.payloadBytes)}
                  </span>
                </button>

                {isOpen ? (
                  <div className="xray-raw-row-body">
                    {ev.source ? (
                      <div className="xray-ide-inspector-source">
                        <span className="xray-meta-inline">代码位置</span>
                        <XRaySourceBadge source={ev.source} />
                      </div>
                    ) : null}
                    <XRayConceptInlineBadges event={ev} />
                    {ev.deferred ? (
                      <div className="xray-deferred-banner">
                        <span>
                          该事件载荷为 {formatBytes(ev.payloadBytes)}，点击立即拉取 100% 原始 JSON。
                        </span>
                        <button
                          type="button"
                          className="xray-mini-btn is-primary"
                          disabled={Boolean(loadingSeqs[ev.seq])}
                          onClick={() => onLoadFullEvent(ev.seq)}
                        >
                          {loadingSeqs[ev.seq] ? (
                            <Loader2 size={11} className="chat-step-spin" />
                          ) : null}
                          <span>加载 100% 原始字节</span>
                        </button>
                      </div>
                    ) : null}

                    {isTruncatedTool ? (
                      <div className="xray-diff-split">
                        <div className="xray-code-block">
                          <div className="xray-code-head">
                            <span>
                              工具真实原始返回（{String(ev.data.rawChars ?? "")} 字符 · 未截断）
                            </span>
                            <CopyButton text={JSON.stringify(ev.data.rawResult, null, 2)} />
                          </div>
                          <pre>{JSON.stringify(ev.data.rawResult, null, 2)}</pre>
                        </div>
                        <div className="xray-code-block is-warn">
                          <div className="xray-code-head">
                            <span>
                              实际喂回给 LLM 的截断包装（
                              {String(ev.data.modelVisibleChars ?? "")} 字符）
                            </span>
                            <CopyButton text={String(ev.data.modelVisibleContent || "")} />
                          </div>
                          <pre>{String(ev.data.modelVisibleContent || "")}</pre>
                        </div>
                      </div>
                    ) : null}

                    <XRayJsonTree
                      value={ev}
                      title={`完整事件 JSON（Seq #${ev.seq} · 0 隐藏 0 过滤）`}
                      defaultExpandDepth={2}
                    />
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
