import {
  ArrowUpRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileCheck2,
  Flag,
  Gauge,
  GitBranch,
  Layers,
  Play,
  Repeat,
  ShieldAlert,
  Wrench,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AgentXRayEvent, AgentXRaySource } from "../../../api/xray.ts";
import { XRayConceptInlineBadges } from "./XRayConceptBadge.tsx";
import { XRayJsonTree, XRaySourceBadge } from "./XRayJsonTree.tsx";

type TreeNodeType = "run" | "agent" | "wave" | "round" | "event";

type TreeItemNode = {
  id: string;
  nodeType: TreeNodeType;
  label: string;
  tag: string;
  tagClass: string;
  seqBadge?: string;
  statusBadge?: { text: string; variant: "ok" | "warn" | "danger" | "accent" | "default" };
  meta?: string;
  source?: AgentXRaySource;
  event?: AgentXRayEvent;
  summaryData?: Record<string, unknown>;
  children: TreeItemNode[];
};

type AgentBucket = {
  agentId: string;
  parentAgentId?: string;
  wave?: number;
  events: AgentXRayEvent[];
  children: AgentBucket[];
  startSeq: number;
  durationMs?: number;
  llmCalls: number;
  toolCalls: number;
  guardrails: number;
  statusNote: string;
};

function readToolName(data?: Record<string, unknown>): string {
  if (!data) return "";
  if (typeof data.toolName === "string" && data.toolName) return data.toolName;
  if (typeof data.name === "string" && data.name) return data.name;
  return "";
}

function isToolFailed(data?: Record<string, unknown>): boolean {
  if (!data) return false;
  return data.ok === false || data.rejected === true || Boolean(data.error);
}

function makeEventNode(ev: AgentXRayEvent, children: TreeItemNode[] = []): TreeItemNode {
  const statusBadge = (() => {
    if (ev.kind === "guardrail_event") {
      const rule = typeof ev.data.rule === "string" ? ev.data.rule.split("_")[0] : "护栏";
      return { text: rule, variant: "warn" as const };
    }
    if (ev.kind === "tool_execution" && isToolFailed(ev.data)) {
      return { text: "失败", variant: "danger" as const };
    }
    if (ev.kind === "tool_execution" && ev.data.truncated === true) {
      return { text: "P-01截断", variant: "warn" as const };
    }
    if (ev.kind === "llm_request" && (ev.data.forced === true || ev.data.forceAnswer === true)) {
      return { text: "强制收口", variant: "danger" as const };
    }
    if (ev.kind === "llm_response" && typeof ev.data.finishReason === "string") {
      return { text: ev.data.finishReason, variant: "accent" as const };
    }
    if (ev.kind === "subagent_lifecycle" && typeof ev.data.status === "string") {
      const st = ev.data.status;
      return {
        text: st,
        variant: st === "complete" ? ("ok" as const) : ("warn" as const),
      };
    }
    if (ev.kind === "graph_checkpoint") {
      const st = String(ev.data.status || "running");
      return {
        text:
          st === "interrupted"
            ? "HITL暂停"
            : st === "failed"
              ? "检查点失败"
              : `CP#${String(ev.data.step ?? "")}`,
        variant:
          st === "completed"
            ? ("ok" as const)
            : st === "failed"
              ? ("danger" as const)
              : ("accent" as const),
      };
    }
    if (ev.kind === "reflection_eval") {
      const verdict = String(ev.data.verdict || "pass");
      return {
        text: verdict === "pass" ? "PASS" : verdict === "revise" ? "触发反思" : "WARN",
        variant: verdict === "pass" ? ("ok" as const) : ("warn" as const),
      };
    }
    if (ev.kind === "memory_event") {
      const phase = String(ev.data.phase || "memory");
      return { text: phase, variant: "accent" as const };
    }
    return undefined;
  })();

  const metaParts: string[] = [];
  if (ev.durationMs !== undefined) metaParts.push(`${ev.durationMs}ms`);
  if (ev.kind === "llm_response") {
    const usage = ev.data.usage as { promptTokens?: number; completionTokens?: number } | undefined;
    if (usage?.promptTokens !== undefined || usage?.completionTokens !== undefined) {
      metaParts.push(`${usage.promptTokens ?? "?"}→${usage.completionTokens ?? "?"} tok`);
    }
  }

  return {
    id: `ev-${ev.seq}`,
    nodeType: "event",
    label: ev.title,
    tag: ev.kind,
    tagClass: `is-${ev.kind}`,
    seqBadge: `#${String(ev.seq).padStart(3, "0")}`,
    statusBadge,
    meta: metaParts.join(" · ") || undefined,
    source: ev.source,
    event: ev,
    children,
  };
}

function buildAgentSubtree(bucket: AgentBucket, depth: number): TreeItemNode {
  const waveBuckets = new Map<number, AgentBucket[]>();
  const nonWaveChildren: AgentBucket[] = [];
  for (const child of bucket.children) {
    if (child.wave !== undefined) {
      const list = waveBuckets.get(child.wave) ?? [];
      list.push(child);
      waveBuckets.set(child.wave, list);
    } else {
      nonWaveChildren.push(child);
    }
  }
  const attachedWaves = new Set<number>();
  const attachedNonWaveIds = new Set<string>();
  let analyzeReposWaveCursor = 0;

  const makeWaveTreeNode = (waveNum: number, workers: AgentBucket[]): TreeItemNode => ({
    id: `wave-${bucket.agentId}-${waveNum}`,
    nodeType: "wave",
    label: `Wave ${waveNum} 并发 Sub-Agent 派发`,
    tag: `Wave ${waveNum}`,
    tagClass: "is-tool",
    statusBadge: { text: `${workers.length} 仓并行`, variant: "accent" },
    meta: `${workers.reduce((sum, w) => sum + w.events.length, 0)} 事件`,
    source: {
      file: "frontend/client/skills/builtin/code-search/repo-worker.ts",
      fn: "createAnalyzeReposBatchTool.execute",
    },
    summaryData: {
      wave: waveNum,
      parentAgentId: bucket.agentId,
      workers: workers.map((w) => ({
        agentId: w.agentId,
        status: w.statusNote || "running",
        llmCalls: w.llmCalls,
        toolCalls: w.toolCalls,
        guardrails: w.guardrails,
        durationMs: w.durationMs,
      })),
    },
    children: workers.map((worker) => buildAgentSubtree(worker, depth + 1)),
  });

  // Group this agent's events into ordered phases / rounds
  const children: TreeItemNode[] = [];
  const roundNodeByKey = new Map<string, TreeItemNode>();
  let lastToolNodeInRound: TreeItemNode | null = null;
  let lastRoundNumber: number | undefined;

  for (const ev of bucket.events) {
    if (ev.round !== undefined) {
      const roundKey = `${bucket.agentId}-round-${ev.round}`;
      let roundNode = roundNodeByKey.get(roundKey);
      if (!roundNode) {
        roundNode = {
          id: roundKey,
          nodeType: "round",
          label: `ReAct Round ${ev.round}`,
          tag: `R${ev.round}`,
          tagClass: "is-wire",
          source: ev.source,
          summaryData: {
            agentId: bucket.agentId,
            round: ev.round,
          },
          children: [],
        };
        roundNodeByKey.set(roundKey, roundNode);
        children.push(roundNode);
      }
      if (lastRoundNumber !== ev.round) {
        lastToolNodeInRound = null;
        lastRoundNumber = ev.round;
      }

      const evNode = makeEventNode(ev);

      // Attach guardrail caused immediately by preceding tool call directly under that tool
      const guardrailToolName = readToolName(ev.data);
      const lastToolName = readToolName(lastToolNodeInRound?.event?.data);
      const isToolGuardrail =
        ev.kind === "guardrail_event" &&
        lastToolNodeInRound !== null &&
        typeof ev.data.rule === "string" &&
        (ev.data.rule.startsWith("P-01") ||
          ev.data.rule.startsWith("P-16") ||
          (Boolean(guardrailToolName) && guardrailToolName === lastToolName));

      if (isToolGuardrail && lastToolNodeInRound) {
        lastToolNodeInRound.children.push(evNode);
      } else {
        roundNode.children.push(evNode);
      }

      if (ev.kind === "tool_execution") {
        lastToolNodeInRound = evNode;
        const toolName = readToolName(ev.data);
        if (toolName === "analyze_repos" && !isToolFailed(ev.data)) {
          const sortedWaves = [...waveBuckets.keys()].sort((a, b) => a - b);
          const nextWave = sortedWaves[analyzeReposWaveCursor];
          if (nextWave !== undefined && !attachedWaves.has(nextWave)) {
            analyzeReposWaveCursor += 1;
            attachedWaves.add(nextWave);
            evNode.children.push(makeWaveTreeNode(nextWave, waveBuckets.get(nextWave) || []));
          }
        } else if (toolName === "run_skill" && nonWaveChildren.length > 0) {
          const skillId =
            typeof (ev.data.args as { skill_id?: unknown } | undefined)?.skill_id === "string"
              ? String((ev.data.args as { skill_id: string }).skill_id)
              : "";
          const matched = nonWaveChildren.filter(
            (child) =>
              !attachedNonWaveIds.has(child.agentId) &&
              (child.agentId === "coordinator" || (skillId && child.agentId.includes(skillId))),
          );
          for (const child of matched) {
            attachedNonWaveIds.add(child.agentId);
            evNode.children.push(buildAgentSubtree(child, depth + 1));
          }
        }
      }
    } else {
      lastToolNodeInRound = null;
      lastRoundNumber = undefined;
      children.push(makeEventNode(ev));
    }
  }

  // Fill round meta summaries
  for (const roundNode of roundNodeByKey.values()) {
    let llm = 0;
    let tools = 0;
    let guardrails = 0;
    let totalMs = 0;
    const visit = (n: TreeItemNode) => {
      if (n.event) {
        if (n.event.kind === "llm_response") llm += 1;
        if (n.event.kind === "tool_execution") tools += 1;
        if (n.event.kind === "guardrail_event") guardrails += 1;
        if (n.event.durationMs) totalMs += n.event.durationMs;
      }
      for (const c of n.children) {
        if (c.nodeType === "event") visit(c);
      }
    };
    visit(roundNode);
    const parts: string[] = [];
    if (llm > 0) parts.push(`${llm} LLM`);
    if (tools > 0) parts.push(`${tools} 工具`);
    if (guardrails > 0) parts.push(`${guardrails} 护栏`);
    if (totalMs > 0) parts.push(`${totalMs}ms`);
    roundNode.meta = parts.join(" · ") || undefined;
    roundNode.summaryData = {
      ...roundNode.summaryData,
      llmCalls: llm,
      toolCalls: tools,
      guardrails,
      durationMs: totalMs,
      eventSeqs: roundNode.children
        .map((c) => c.event?.seq)
        .filter((s): s is number => typeof s === "number"),
    };
  }

  // Attach any remaining waves / sub-agents not attached under a specific tool node
  for (const [waveNum, workers] of [...waveBuckets.entries()].sort((a, b) => a[0] - b[0])) {
    if (!attachedWaves.has(waveNum)) {
      children.push(makeWaveTreeNode(waveNum, workers));
    }
  }
  for (const child of nonWaveChildren) {
    if (!attachedNonWaveIds.has(child.agentId)) {
      children.push(buildAgentSubtree(child, depth + 1));
    }
  }

  const metaParts: string[] = [
    `${bucket.events.length} 事件`,
    `${bucket.llmCalls} LLM`,
    `${bucket.toolCalls} 工具`,
  ];
  if (bucket.guardrails > 0) metaParts.push(`${bucket.guardrails} 护栏`);
  if (bucket.durationMs) metaParts.push(`${(bucket.durationMs / 1000).toFixed(1)}s`);

  return {
    id: `agent-${bucket.agentId}`,
    nodeType: "agent",
    label: bucket.agentId,
    tag:
      bucket.wave !== undefined ? `Wave ${bucket.wave}` : depth === 0 ? "Root Agent" : "Sub-Agent",
    tagClass: depth === 0 ? "is-wire" : "is-tool",
    statusBadge: bucket.statusNote
      ? {
          text: bucket.statusNote,
          variant: bucket.statusNote === "complete" ? "ok" : "warn",
        }
      : undefined,
    meta: metaParts.join(" · "),
    source: bucket.events[0]?.source,
    summaryData: {
      agentId: bucket.agentId,
      parentAgentId: bucket.parentAgentId ?? null,
      wave: bucket.wave ?? null,
      eventsCount: bucket.events.length,
      llmCalls: bucket.llmCalls,
      toolCalls: bucket.toolCalls,
      guardrails: bucket.guardrails,
      durationMs: bucket.durationMs ?? null,
      status: bucket.statusNote || "done",
    },
    children,
  };
}

function buildExecutionTree(events: AgentXRayEvent[]): TreeItemNode[] {
  if (!events.length) return [];

  const runStartEvents: AgentXRayEvent[] = [];
  const runEndEvents: AgentXRayEvent[] = [];
  const otherSystemEvents: AgentXRayEvent[] = [];
  const bucketMap = new Map<string, AgentBucket>();

  for (const ev of events) {
    if (ev.agentId === "system") {
      if (ev.kind === "run_start") runStartEvents.push(ev);
      else if (ev.kind === "run_end") runEndEvents.push(ev);
      else otherSystemEvents.push(ev);
      continue;
    }
    let bucket = bucketMap.get(ev.agentId);
    if (!bucket) {
      bucket = {
        agentId: ev.agentId,
        parentAgentId: ev.parentAgentId,
        wave: ev.wave,
        events: [],
        children: [],
        startSeq: ev.seq,
        llmCalls: 0,
        toolCalls: 0,
        guardrails: 0,
        statusNote: "",
      };
      bucketMap.set(ev.agentId, bucket);
    }
    if (!bucket.parentAgentId && ev.parentAgentId && ev.parentAgentId !== ev.agentId) {
      bucket.parentAgentId = ev.parentAgentId;
    }
    if (bucket.wave === undefined && ev.wave !== undefined) {
      bucket.wave = ev.wave;
    }
    bucket.events.push(ev);
    if (ev.kind === "llm_response") bucket.llmCalls += 1;
    if (ev.kind === "tool_execution") bucket.toolCalls += 1;
    if (ev.kind === "guardrail_event") bucket.guardrails += 1;
    if (ev.kind === "subagent_lifecycle" && ev.data.phase === "end") {
      bucket.durationMs = ev.durationMs;
      bucket.statusNote = String(ev.data.status || "");
    }
  }

  const rootBuckets: AgentBucket[] = [];
  for (const bucket of bucketMap.values()) {
    const parent = bucket.parentAgentId ? bucketMap.get(bucket.parentAgentId) : undefined;
    if (parent && parent.agentId !== bucket.agentId) {
      parent.children.push(bucket);
    } else {
      rootBuckets.push(bucket);
    }
  }

  const sortBuckets = (list: AgentBucket[]) => {
    list.sort((a, b) => (a.wave ?? 0) - (b.wave ?? 0) || a.startSeq - b.startSeq);
    for (const item of list) sortBuckets(item.children);
  };
  sortBuckets(rootBuckets);

  const rootChildren: TreeItemNode[] = [
    ...runStartEvents.map((ev) => makeEventNode(ev)),
    ...otherSystemEvents.map((ev) => makeEventNode(ev)),
    ...rootBuckets.map((bucket) => buildAgentSubtree(bucket, 0)),
    ...runEndEvents.map((ev) => makeEventNode(ev)),
  ];

  const runStart = runStartEvents[0];
  const runEnd = runEndEvents[runEndEvents.length - 1];
  const runStatus =
    typeof runEnd?.data.status === "string"
      ? runEnd.data.status
      : runStart
        ? "running"
        : "completed";

  const rootNode: TreeItemNode = {
    id: "tree-root-run",
    nodeType: "run",
    label:
      typeof runStart?.data.userPrompt === "string" && runStart.data.userPrompt.trim()
        ? `Run · ${runStart.data.userPrompt.trim().slice(0, 64)}`
        : `Run · ${events[0].runId.slice(0, 28)}`,
    tag: "Run",
    tagClass: "is-context",
    statusBadge: {
      text: runStatus,
      variant:
        runStatus === "succeeded" || runStatus === "completed"
          ? "ok"
          : runStatus === "failed"
            ? "danger"
            : "accent",
    },
    meta: [
      `${events.length} 事件`,
      runEnd?.durationMs ? `${(runEnd.durationMs / 1000).toFixed(1)}s` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    source: runStart?.source ?? events[0]?.source,
    summaryData: {
      runId: events[0].runId,
      status: runStatus,
      eventCount: events.length,
      rootAgents: rootBuckets.map((b) => b.agentId),
      durationMs: runEnd?.durationMs ?? null,
    },
    children: rootChildren,
  };

  return [rootNode];
}

function collectNodes(nodes: TreeItemNode[], out: Map<string, TreeItemNode> = new Map()) {
  for (const node of nodes) {
    out.set(node.id, node);
    collectNodes(node.children, out);
  }
  return out;
}

function defaultExpandedIds(nodes: TreeItemNode[], mode: "all" | "rounds" | "none"): Set<string> {
  const set = new Set<string>();
  if (mode === "none") {
    if (nodes[0]) set.add(nodes[0].id);
    return set;
  }
  const visit = (list: TreeItemNode[], depth: number) => {
    for (const node of list) {
      if (node.children.length === 0) continue;
      if (mode === "all") {
        set.add(node.id);
      } else {
        // "rounds": expand root, root agent, rounds, waves, and tools with children; keep deep worker rounds collapsible
        if (
          node.nodeType === "run" ||
          (node.nodeType === "agent" && depth <= 2) ||
          (node.nodeType === "round" && depth <= 3) ||
          node.nodeType === "wave" ||
          (node.nodeType === "event" && depth <= 4)
        ) {
          set.add(node.id);
        }
      }
      visit(node.children, depth + 1);
    }
  };
  visit(nodes, 0);
  return set;
}

function NodeIcon({ node }: { node: TreeItemNode }) {
  if (node.nodeType === "run") return <Play size={12} className="xray-tree-icon is-run" />;
  if (node.nodeType === "agent") return <Bot size={12} className="xray-tree-icon is-agent" />;
  if (node.nodeType === "wave") return <GitBranch size={12} className="xray-tree-icon is-wave" />;
  if (node.nodeType === "round") return <Repeat size={12} className="xray-tree-icon is-round" />;
  const kind = node.event?.kind;
  if (kind === "tool_execution") return <Wrench size={12} className="xray-tree-icon is-tool" />;
  if (kind === "guardrail_event") {
    return <ShieldAlert size={12} className="xray-tree-icon is-guardrail" />;
  }
  if (kind === "llm_request" || kind === "llm_response") {
    return <Cpu size={12} className="xray-tree-icon is-llm" />;
  }
  if (kind === "budget_tick") return <Gauge size={12} className="xray-tree-icon is-budget" />;
  if (kind === "evidence_ledger") {
    return <FileCheck2 size={12} className="xray-tree-icon is-ledger" />;
  }
  if (kind === "subagent_lifecycle") {
    return <GitBranch size={12} className="xray-tree-icon is-wave" />;
  }
  if (kind === "agent_start") return <Zap size={12} className="xray-tree-icon is-agent" />;
  if (kind === "run_end" || kind === "run_start") {
    return <Flag size={12} className="xray-tree-icon is-run" />;
  }
  return <Layers size={12} className="xray-tree-icon" />;
}

function IdeTreeBranch({
  nodes,
  expandedIds,
  selectedId,
  onToggle,
  onSelect,
  isRoot = false,
}: {
  nodes: TreeItemNode[];
  expandedIds: Set<string>;
  selectedId: string;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  isRoot?: boolean;
}) {
  return (
    <ul className={"xray-ide-tree" + (isRoot ? " is-root" : "")} role={isRoot ? "tree" : "group"}>
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const isOpen = hasChildren && expandedIds.has(node.id);
        const isSelected = selectedId === node.id;
        return (
          <li
            key={node.id}
            role="treeitem"
            aria-expanded={hasChildren ? isOpen : undefined}
            aria-selected={isSelected}
            className={
              "xray-ide-li" +
              (isRoot ? " is-root-li" : "") +
              (node.event?.kind === "guardrail_event" ? " is-guardrail-li" : "")
            }
          >
            <div
              className={"xray-ide-row" + (isSelected ? " is-selected" : "")}
              onClick={() => onSelect(node.id)}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className="xray-ide-caret"
                  aria-label={isOpen ? "折叠分支" : "展开分支"}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggle(node.id);
                  }}
                >
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
              ) : (
                <span className="xray-ide-leaf-dot" aria-hidden="true" />
              )}

              <NodeIcon node={node} />

              {node.seqBadge ? <code className="xray-seq">{node.seqBadge}</code> : null}
              <span className={`xray-tag ${node.tagClass}`}>{node.tag}</span>
              <span className="xray-ide-label" title={node.label}>
                {node.label}
              </span>
              {node.statusBadge ? (
                <span className={`xray-badge is-${node.statusBadge.variant}`}>
                  {node.statusBadge.text}
                </span>
              ) : null}
              {node.meta ? <span className="xray-ide-meta">{node.meta}</span> : null}
            </div>

            {hasChildren && isOpen ? (
              <IdeTreeBranch
                nodes={node.children}
                expandedIds={expandedIds}
                selectedId={selectedId}
                onToggle={onToggle}
                onSelect={onSelect}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function XRayExecutionTree({
  events,
  onJumpToSeq,
}: {
  events: AgentXRayEvent[];
  onJumpToSeq: (seq: number) => void;
}) {
  const treeRoots = useMemo(() => buildExecutionTree(events), [events]);
  const nodeMap = useMemo(() => collectNodes(treeRoots), [treeRoots]);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    defaultExpandedIds(treeRoots, "rounds"),
  );
  const [selectedId, setSelectedId] = useState<string>("");

  const runFingerprint = events[0]?.runId || "";
  useEffect(() => {
    setExpandedIds(defaultExpandedIds(treeRoots, "rounds"));
    const firstInteresting =
      events.find((ev) => ev.kind === "llm_response" || ev.kind === "tool_execution") || events[0];
    setSelectedId(firstInteresting ? `ev-${firstInteresting.seq}` : treeRoots[0]?.id || "");
  }, [runFingerprint, treeRoots.length]);

  const selectedNode = nodeMap.get(selectedId) ?? treeRoots[0] ?? null;

  if (!events.length) {
    return <div className="xray-empty">当前档案暂无执行节点。</div>;
  }

  function toggleNode(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const selectedEvent = selectedNode?.event;
  const thinking =
    selectedEvent?.kind === "llm_response" && typeof selectedEvent.data.thinking === "string"
      ? selectedEvent.data.thinking
      : "";
  const subEndResult =
    selectedEvent?.kind === "subagent_lifecycle" && selectedEvent.data.phase === "end"
      ? (selectedEvent.data.parsedResult as
          | {
              summary?: string;
              inboundContracts?: unknown[];
              outboundContracts?: unknown[];
              dataModels?: string[];
            }
          | undefined)
      : undefined;

  return (
    <div className="xray-ide-split">
      <section className="xray-ide-tree-pane" aria-label="Agent 调用执行树">
        <div className="xray-ide-toolbar">
          <div className="xray-ide-toolbar-left">
            <span className="xray-ide-toolbar-title">调用执行树</span>
            <span className="xray-meta-inline">
              {nodeMap.size} 节点 · {events.length} 事件
            </span>
          </div>
          <div className="xray-ide-toolbar-actions">
            <button
              type="button"
              className="xray-mini-btn"
              onClick={() => setExpandedIds(defaultExpandedIds(treeRoots, "all"))}
            >
              全部展开
            </button>
            <button
              type="button"
              className="xray-mini-btn"
              onClick={() => setExpandedIds(defaultExpandedIds(treeRoots, "rounds"))}
            >
              展开到轮次
            </button>
            <button
              type="button"
              className="xray-mini-btn"
              onClick={() => setExpandedIds(defaultExpandedIds(treeRoots, "none"))}
            >
              全部折叠
            </button>
          </div>
        </div>

        <div className="xray-ide-tree-scroll">
          <IdeTreeBranch
            nodes={treeRoots}
            expandedIds={expandedIds}
            selectedId={selectedNode?.id || ""}
            onToggle={toggleNode}
            onSelect={setSelectedId}
            isRoot
          />
        </div>
      </section>

      <section className="xray-ide-inspector" aria-label="选中节点详情检查器">
        {selectedNode ? (
          <>
            <div className="xray-ide-inspector-head">
              <div className="xray-card-head-left">
                {selectedNode.seqBadge ? (
                  <code className="xray-seq">{selectedNode.seqBadge}</code>
                ) : null}
                <span className={`xray-tag ${selectedNode.tagClass}`}>{selectedNode.tag}</span>
                <strong>{selectedNode.label}</strong>
              </div>
              {selectedEvent ? (
                <button
                  type="button"
                  className="xray-mini-btn"
                  title="在全量事件流中定位到该条完整原始事件"
                  onClick={() => onJumpToSeq(selectedEvent.seq)}
                >
                  <span>跳到事件流</span>
                  <ArrowUpRight size={11} />
                </button>
              ) : null}
            </div>

            {selectedNode.source ? (
              <div className="xray-ide-inspector-source">
                <span className="xray-meta-inline">源码入口</span>
                <XRaySourceBadge source={selectedNode.source} />
              </div>
            ) : null}

            {selectedEvent ? <XRayConceptInlineBadges event={selectedEvent} /> : null}

            {thinking ? (
              <div className="xray-code-block is-thinking">
                <div className="xray-code-head">
                  <span>模型完整思考（{thinking.length} 字符）</span>
                </div>
                <pre>{thinking}</pre>
              </div>
            ) : null}

            {subEndResult ? (
              <div className="xray-code-block is-tool">
                <div className="xray-code-head">
                  <span>
                    Sub-Agent 回传结构化契约（入站 {subEndResult.inboundContracts?.length ?? 0} 条 ·
                    出站 {subEndResult.outboundContracts?.length ?? 0} 条）
                  </span>
                </div>
                <pre>{JSON.stringify(subEndResult, null, 2)}</pre>
              </div>
            ) : null}

            <XRayJsonTree
              value={selectedEvent ? selectedEvent : (selectedNode.summaryData ?? {})}
              title={
                selectedEvent ? `载荷 · Seq #${selectedEvent.seq}` : `汇总 · ${selectedNode.label}`
              }
              defaultExpandDepth={2}
            />
          </>
        ) : (
          <div className="xray-empty">点击左侧树中任意节点查看源码定位与带注释载荷。</div>
        )}
      </section>
    </div>
  );
}
