import { Check, Copy, GitMerge, Info, ZoomIn, ZoomOut } from "lucide-react";
import { useMemo, useState } from "react";
import type { AgentXRayEvent, AgentXRayRunSummary, AgentXRaySource } from "../../../api/xray.ts";
import { shortSourceFile, XRaySourceBadge } from "./XRayJsonTree.tsx";

export type FlowNodeVariant =
  | "start"
  | "context"
  | "llm"
  | "decision"
  | "tool"
  | "worker"
  | "guardrail"
  | "ledger"
  | "action"
  | "checkpoint"
  | "reflection"
  | "memory"
  | "end";

export type FlowNode = {
  id: string;
  variant: FlowNodeVariant;
  title: string;
  subtitle: string;
  badge?: string;
  seq: number;
  source?: AgentXRaySource;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type FlowEdge = {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind: "normal" | "loop" | "guardrail" | "fanout" | "fanin";
  path: string;
  labelX?: number;
  labelY?: number;
};

export type FlowWaveBox = {
  id: string;
  wave: number;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type FlowGraph = {
  width: number;
  height: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  waveBoxes: FlowWaveBox[];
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

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function escapeMermaid(text: string): string {
  return text.replace(/"/g, "'").replace(/[\r\n]+/g, " ");
}

type WorkerSummary = {
  agentId: string;
  repo: string;
  wave: number;
  startSeq: number;
  llmCalls: number;
  toolCalls: number;
  guardrails: number;
  status: string;
  durationMs?: number;
  source?: AgentXRaySource;
};

type FlowStage =
  | {
      kind: "single";
      variant: FlowNodeVariant;
      title: string;
      subtitle: string;
      badge?: string;
      seq: number;
      source?: AgentXRaySource;
      guardrail?: AgentXRayEvent;
    }
  | {
      kind: "tools";
      items: Array<{
        title: string;
        subtitle: string;
        badge?: string;
        seq: number;
        source?: AgentXRaySource;
      }>;
      guardrail?: AgentXRayEvent;
    }
  | { kind: "wave"; wave: number; workers: WorkerSummary[] };

function deriveStages(
  events: AgentXRayEvent[],
  run?: AgentXRayRunSummary | null,
): {
  stages: FlowStage[];
  loopTargets: Array<{ fromStageIdx: number; toStageIdx: number; label: string }>;
} {
  if (!events.length) return { stages: [], loopTargets: [] };

  // Collect wave workers separately
  const workerMap = new Map<string, WorkerSummary>();
  for (const ev of events) {
    if (ev.wave === undefined) continue;
    let worker = workerMap.get(ev.agentId);
    if (!worker) {
      const repoName =
        typeof ev.data.repo === "string"
          ? ev.data.repo
          : ev.agentId.replace(/^worker:/, "").split("#")[0];
      worker = {
        agentId: ev.agentId,
        repo: repoName,
        wave: ev.wave,
        startSeq: ev.seq,
        llmCalls: 0,
        toolCalls: 0,
        guardrails: 0,
        status: "done",
        source: ev.source,
      };
      workerMap.set(ev.agentId, worker);
    }
    if (ev.kind === "llm_response") worker.llmCalls += 1;
    if (ev.kind === "tool_execution") worker.toolCalls += 1;
    if (ev.kind === "guardrail_event") worker.guardrails += 1;
    if (ev.kind === "subagent_lifecycle" && ev.data.phase === "end") {
      worker.status = String(ev.data.status || "complete");
      worker.durationMs = ev.durationMs;
    }
  }

  const workersByWave = new Map<number, WorkerSummary[]>();
  for (const w of workerMap.values()) {
    const list = workersByWave.get(w.wave) ?? [];
    list.push(w);
    workersByWave.set(w.wave, list);
  }
  const sortedWaveNums = [...workersByWave.keys()].sort((a, b) => a - b);
  const emittedWaves = new Set<number>();
  let waveCursor = 0;

  // Mainline events (exclude wave sub-agent internal chatter so the top-level flow stays readable)
  const mainEvents = events.filter((ev) => ev.wave === undefined);
  const stages: FlowStage[] = [];
  const loopTargets: Array<{ fromStageIdx: number; toStageIdx: number; label: string }> = [];

  const runStart = mainEvents.find((ev) => ev.kind === "run_start");
  const runEnd = [...mainEvents].reverse().find((ev) => ev.kind === "run_end");

  stages.push({
    kind: "single",
    variant: "start",
    title: "开始运行",
    subtitle: clip(run?.userPrompt || String(runStart?.data.userPrompt || events[0].title), 24),
    badge: run?.model || String(runStart?.data.model || ""),
    seq: runStart?.seq ?? events[0].seq,
    source: runStart?.source ?? events[0].source,
  });

  // Walk non-system mainline events chronologically
  const bodyEvents = mainEvents.filter(
    (ev) => ev.kind !== "run_start" && ev.kind !== "run_end" && ev.kind !== "budget_tick",
  );

  // Group contiguous round events while preserving ordering of non-round phases
  let idx = 0;
  let lastRoundTailStageIdx: number | null = null;
  let lastRoundHadTools = false;

  while (idx < bodyEvents.length) {
    const ev = bodyEvents[idx];

    if (ev.kind === "context_assembled") {
      stages.push({
        kind: "single",
        variant: "context",
        title: "上下文与 Prompt 组装",
        subtitle: clip(ev.title, 36),
        badge: ev.agentId,
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "agent_start") {
      const toolsCount = Array.isArray(ev.data.tools) ? ev.data.tools.length : undefined;
      stages.push({
        kind: "single",
        variant: "context",
        title: `启动 ${ev.agentId}`,
        subtitle:
          toolsCount !== undefined ? `注册 ${toolsCount} 个工具 Schema` : clip(ev.title, 34),
        badge: "Agent",
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "evidence_ledger") {
      stages.push({
        kind: "single",
        variant: "ledger",
        title: "EvidenceLedger 证据核验",
        subtitle: clip(ev.title, 36),
        badge: "反幻觉",
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "action_execution") {
      stages.push({
        kind: "single",
        variant: "action",
        title: clip(ev.title, 32),
        subtitle: String(ev.data.intent || ev.data.phase || ev.agentId),
        badge: ev.durationMs ? `${ev.durationMs}ms` : ev.agentId,
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "graph_checkpoint") {
      const nodeLabel = String(ev.data.nodeLabel || ev.data.nodeId || "node");
      const nextNode = String(ev.data.nextNode || "");
      const edgeLabel = typeof ev.data.edgeLabel === "string" ? ev.data.edgeLabel : "";
      const cpStatus = String(ev.data.status || "running");
      const stepNum = ev.data.step !== undefined ? `CP#${String(ev.data.step)}` : "CP";
      stages.push({
        kind: "single",
        variant: "checkpoint",
        title: clip(`StateGraph · ${nodeLabel}`, 34),
        subtitle: clip(
          edgeLabel ? `${edgeLabel} → ${nextNode}` : `转移 → ${nextNode || "__end__"}`,
          36,
        ),
        badge: cpStatus === "interrupted" ? "HITL暂停" : stepNum,
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "reflection_eval") {
      const verdict = String(ev.data.verdict || "pass");
      const phase = String(ev.data.phase || "evaluate");
      stages.push({
        kind: "single",
        variant: "reflection",
        title: phase === "post_revision" ? "Critic 反思修订复验" : "Critic 证据评估",
        subtitle: clip(ev.title, 36),
        badge: verdict === "pass" ? "PASS" : verdict === "revise" ? "触发修订" : "WARN",
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    if (ev.kind === "memory_event") {
      const phase = String(ev.data.phase || "memory");
      const phaseLabels: Record<string, string> = {
        recall: "长期记忆召回",
        save: "沉淀长期记忆",
        history_search: "SQL 历史检索",
        compaction: "上下文压缩",
        model_routing: "多模型路由",
        extract: "压缩提炼记忆",
      };
      stages.push({
        kind: "single",
        variant: "memory",
        title: phaseLabels[phase] || "记忆/路由事件",
        subtitle: clip(ev.title, 36),
        badge: phase,
        seq: ev.seq,
        source: ev.source,
      });
      idx += 1;
      continue;
    }

    // Check if this starts a round slice (same agentId + same round)
    if (ev.round !== undefined) {
      const roundNum = ev.round;
      const agentId = ev.agentId;
      const slice: AgentXRayEvent[] = [];
      while (
        idx < bodyEvents.length &&
        bodyEvents[idx].round === roundNum &&
        bodyEvents[idx].agentId === agentId
      ) {
        slice.push(bodyEvents[idx]);
        idx += 1;
      }

      const reqEv = slice.find((e) => e.kind === "llm_request");
      const respEv = [...slice].reverse().find((e) => e.kind === "llm_response");
      const toolEvs = slice.filter((e) => e.kind === "tool_execution");
      const guardEvs = slice.filter((e) => e.kind === "guardrail_event");
      const roundStartStageIdx = stages.length;

      if (lastRoundHadTools && lastRoundTailStageIdx !== null) {
        loopTargets.push({
          fromStageIdx: lastRoundTailStageIdx,
          toStageIdx: roundStartStageIdx,
          label: `回写结果 → R${roundNum}`,
        });
      }

      if (reqEv || respEv) {
        const primary = respEv ?? reqEv!;
        const usage = primary.data.usage as
          { promptTokens?: number; completionTokens?: number } | undefined;
        const finish =
          typeof primary.data.finishReason === "string" ? primary.data.finishReason : "";
        const forced = Boolean(reqEv?.data.forced || reqEv?.data.forceAnswer);
        const subParts: string[] = [];
        if (finish) subParts.push(`finish=${finish}`);
        if (usage?.promptTokens !== undefined) {
          subParts.push(`${usage.promptTokens}→${usage.completionTokens ?? "?"} tok`);
        }
        if (primary.durationMs) subParts.push(`${primary.durationMs}ms`);
        if (forced) subParts.push("强制收口");

        const nonToolGuard = guardEvs.find(
          (g) => !(typeof g.data.rule === "string" && g.data.rule.startsWith("P-01")),
        );

        stages.push({
          kind: "single",
          variant: "llm",
          title: `Round ${roundNum} · LLM 推理`,
          subtitle: subParts.join(" · ") || clip(primary.title, 34),
          badge: agentId,
          seq: primary.seq,
          source: primary.source,
          guardrail: toolEvs.length === 0 ? nonToolGuard : undefined,
        });
      }

      if (toolEvs.length > 0) {
        stages.push({
          kind: "single",
          variant: "decision",
          title: `调用 ${toolEvs.length} 个工具?`,
          subtitle: toolEvs
            .map((t) => readToolName(t.data) || "tool")
            .slice(0, 3)
            .join(", "),
          seq: respEv?.seq ?? toolEvs[0].seq,
          source: respEv?.source ?? toolEvs[0].source,
        });

        const toolGuard =
          guardEvs.find((g) => typeof g.data.rule === "string" && g.data.rule.startsWith("P-01")) ??
          guardEvs[0];

        // Split tools into batches of at most 3 side-by-side cards so width stays clean
        for (let t = 0; t < toolEvs.length; t += 3) {
          const chunk = toolEvs.slice(t, t + 3);
          stages.push({
            kind: "tools",
            items: chunk.map((toolEv) => ({
              title: readToolName(toolEv.data) || toolEv.title,
              subtitle: clip(String(toolEv.data.summary || toolEv.data.error || toolEv.title), 26),
              badge: isToolFailed(toolEv.data)
                ? "失败"
                : toolEv.data.truncated === true
                  ? "P-01截断"
                  : toolEv.durationMs !== undefined
                    ? `${toolEv.durationMs}ms`
                    : undefined,
              seq: toolEv.seq,
              source: toolEv.source,
            })),
            guardrail: t === 0 ? toolGuard : undefined,
          });
        }

        // If analyze_repos was called in this round, fan-out the matching Wave here
        const hasAnalyzeRepos = toolEvs.some(
          (t) => readToolName(t.data) === "analyze_repos" && !isToolFailed(t.data),
        );
        if (hasAnalyzeRepos) {
          const nextWave = sortedWaveNums[waveCursor];
          if (nextWave !== undefined && !emittedWaves.has(nextWave)) {
            waveCursor += 1;
            emittedWaves.add(nextWave);
            stages.push({
              kind: "wave",
              wave: nextWave,
              workers: workersByWave.get(nextWave) || [],
            });
          }
        }

        lastRoundTailStageIdx = stages.length - 1;
        lastRoundHadTools = true;
      } else {
        if (!reqEv && !respEv && guardEvs.length > 0) {
          for (const g of guardEvs) {
            stages.push({
              kind: "single",
              variant: "guardrail",
              title: clip(String(g.data.rule || "护栏触发"), 28),
              subtitle: clip(g.title, 34),
              badge: `R${roundNum}`,
              seq: g.seq,
              source: g.source,
            });
          }
        }
        lastRoundTailStageIdx = stages.length - 1;
        lastRoundHadTools = false;
      }
      continue;
    }

    // Fallback for standalone non-round events (guardrails, synthesis LLM calls, etc.)
    if (ev.kind === "guardrail_event") {
      stages.push({
        kind: "single",
        variant: "guardrail",
        title: clip(String(ev.data.rule || "工程护栏"), 30),
        subtitle: clip(ev.title, 36),
        badge: ev.agentId,
        seq: ev.seq,
        source: ev.source,
      });
    } else if (ev.kind === "llm_response" || ev.kind === "llm_request") {
      // Combine consecutive llm_request + llm_response when round is undefined (e.g. P-07 synthesis)
      const nextEv = bodyEvents[idx + 1];
      if (
        ev.kind === "llm_request" &&
        nextEv?.kind === "llm_response" &&
        nextEv.round === undefined
      ) {
        idx += 1;
        stages.push({
          kind: "single",
          variant: "llm",
          title: clip(nextEv.title, 32),
          subtitle: nextEv.durationMs ? `${nextEv.durationMs}ms` : ev.agentId,
          badge: nextEv.agentId,
          seq: nextEv.seq,
          source: nextEv.source,
        });
      } else {
        stages.push({
          kind: "single",
          variant: "llm",
          title: clip(ev.title, 32),
          subtitle: ev.durationMs ? `${ev.durationMs}ms` : ev.agentId,
          badge: ev.agentId,
          seq: ev.seq,
          source: ev.source,
        });
      }
    } else if (ev.kind === "tool_execution") {
      stages.push({
        kind: "tools",
        items: [
          {
            title: readToolName(ev.data) || ev.title,
            subtitle: clip(String(ev.data.summary || ev.data.error || ev.title), 26),
            badge: isToolFailed(ev.data)
              ? "失败"
              : ev.durationMs
                ? `${ev.durationMs}ms`
                : undefined,
            seq: ev.seq,
            source: ev.source,
          },
        ],
      });
    }
    idx += 1;
  }

  // Emit any waves that weren't tied to an explicit analyze_repos tool event (e.g. legacy traces)
  for (const waveNum of sortedWaveNums) {
    if (!emittedWaves.has(waveNum)) {
      emittedWaves.add(waveNum);
      stages.push({
        kind: "wave",
        wave: waveNum,
        workers: workersByWave.get(waveNum) || [],
      });
    }
  }

  const endStatus = String(runEnd?.data.status || run?.status || "completed");
  const endDuration = runEnd?.durationMs ?? run?.durationMs ?? undefined;
  stages.push({
    kind: "single",
    variant: "end",
    title: `运行结束 · ${endStatus}`,
    subtitle: [
      `${events.length} 条事件`,
      endDuration !== undefined ? `${(endDuration / 1000).toFixed(2)}s` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    badge: endStatus,
    seq: runEnd?.seq ?? events[events.length - 1].seq,
    source: runEnd?.source ?? events[events.length - 1].source,
  });

  return { stages, loopTargets };
}

export function buildFlowGraph(
  events: AgentXRayEvent[],
  run?: AgentXRayRunSummary | null,
): FlowGraph {
  const { stages, loopTargets } = deriveStages(events, run);
  if (!stages.length) {
    return { width: 640, height: 120, nodes: [], edges: [], waveBoxes: [] };
  }

  const hasSideGuardrail = stages.some(
    (s) => (s.kind === "single" || s.kind === "tools") && Boolean(s.guardrail),
  );
  const maxParallelCount = Math.max(
    1,
    ...stages.map((s) =>
      s.kind === "tools" ? s.items.length : s.kind === "wave" ? Math.min(4, s.workers.length) : 1,
    ),
  );

  const cardW = 196;
  const cardGap = 16;
  const mainColWidth = Math.max(270, maxParallelCount * cardW + (maxParallelCount - 1) * cardGap);
  const leftMargin = loopTargets.length > 0 ? 116 : 36;
  const rightGuardWidth = hasSideGuardrail ? 236 : 36;
  const centerX = leftMargin + mainColWidth / 2;
  const totalWidth = leftMargin + mainColWidth + rightGuardWidth + 24;

  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const waveBoxes: FlowWaveBox[] = [];
  const stageAnchors: Array<{ entryNodes: FlowNode[]; exitNodes: FlowNode[]; yMid: number }> = [];

  let cursorY = 24;
  let edgeSeq = 0;

  for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
    const stage = stages[sIdx];
    const entryNodes: FlowNode[] = [];
    const exitNodes: FlowNode[] = [];
    let stageHeight = 58;

    if (stage.kind === "single") {
      const isDecision = stage.variant === "decision";
      const isTerminal = stage.variant === "start" || stage.variant === "end";
      const w = isDecision ? 210 : isTerminal ? 260 : 284;
      const h = isDecision ? 54 : 62;
      const node: FlowNode = {
        id: `n-${sIdx}`,
        variant: stage.variant,
        title: stage.title,
        subtitle: stage.subtitle,
        badge: stage.badge,
        seq: stage.seq,
        source: stage.source,
        x: centerX - w / 2,
        y: cursorY,
        w,
        h,
      };
      nodes.push(node);
      entryNodes.push(node);
      exitNodes.push(node);
      stageHeight = h;

      if (stage.guardrail) {
        const gW = 204;
        const gH = 56;
        const gNode: FlowNode = {
          id: `g-${sIdx}`,
          variant: "guardrail",
          title: clip(String(stage.guardrail.data.rule || "护栏触发"), 24),
          subtitle: clip(stage.guardrail.title, 26),
          badge: `#${stage.guardrail.seq}`,
          seq: stage.guardrail.seq,
          source: stage.guardrail.source,
          x: leftMargin + mainColWidth + 28,
          y: cursorY + (h - gH) / 2,
          w: gW,
          h: gH,
        };
        nodes.push(gNode);
        edgeSeq += 1;
        edges.push({
          id: `e-${edgeSeq}`,
          from: node.id,
          to: gNode.id,
          kind: "guardrail",
          label: "护栏",
          path: `M ${node.x + node.w} ${node.y + node.h / 2} L ${gNode.x} ${gNode.y + gNode.h / 2}`,
          labelX: (node.x + node.w + gNode.x) / 2,
          labelY: node.y + node.h / 2 - 7,
        });
      }
    } else if (stage.kind === "tools") {
      const count = stage.items.length;
      const rowW = count * cardW + (count - 1) * cardGap;
      const startX = centerX - rowW / 2;
      const h = 62;
      for (let i = 0; i < count; i += 1) {
        const item = stage.items[i];
        const node: FlowNode = {
          id: `n-${sIdx}-t${i}`,
          variant: "tool",
          title: clip(item.title, 22),
          subtitle: item.subtitle,
          badge: item.badge,
          seq: item.seq,
          source: item.source,
          x: startX + i * (cardW + cardGap),
          y: cursorY,
          w: cardW,
          h,
        };
        nodes.push(node);
        entryNodes.push(node);
        exitNodes.push(node);
      }
      stageHeight = h;

      if (stage.guardrail) {
        const rightMost = exitNodes[exitNodes.length - 1];
        const gW = 204;
        const gH = 56;
        const gNode: FlowNode = {
          id: `g-${sIdx}`,
          variant: "guardrail",
          title: clip(String(stage.guardrail.data.rule || "护栏触发"), 24),
          subtitle: clip(stage.guardrail.title, 26),
          badge: `#${stage.guardrail.seq}`,
          seq: stage.guardrail.seq,
          source: stage.guardrail.source,
          x: leftMargin + mainColWidth + 28,
          y: cursorY + (h - gH) / 2,
          w: gW,
          h: gH,
        };
        nodes.push(gNode);
        edgeSeq += 1;
        edges.push({
          id: `e-${edgeSeq}`,
          from: rightMost.id,
          to: gNode.id,
          kind: "guardrail",
          label: "拦截/截断",
          path: `M ${rightMost.x + rightMost.w} ${rightMost.y + rightMost.h / 2} L ${gNode.x} ${gNode.y + gNode.h / 2}`,
          labelX: (rightMost.x + rightMost.w + gNode.x) / 2,
          labelY: rightMost.y + rightMost.h / 2 - 7,
        });
      }
    } else if (stage.kind === "wave") {
      const workers = stage.workers;
      const cols = Math.min(4, Math.max(1, workers.length));
      const rows = Math.ceil(workers.length / cols);
      const wCardW = Math.min(cardW, Math.floor((mainColWidth - 28 - (cols - 1) * cardGap) / cols));
      const wCardH = 64;
      const boxPadTop = 32;
      const boxPadBottom = 14;
      const boxPadX = 14;
      const gridW = cols * wCardW + (cols - 1) * cardGap;
      const boxW = Math.max(280, gridW + boxPadX * 2);
      const boxH = boxPadTop + rows * wCardH + (rows - 1) * 12 + boxPadBottom;
      const boxX = centerX - boxW / 2;

      waveBoxes.push({
        id: `wave-box-${sIdx}`,
        wave: stage.wave,
        label: `Wave ${stage.wave} 并发扇出 · ${workers.length} 个仓级 Sub-Agent`,
        x: boxX,
        y: cursorY,
        w: boxW,
        h: boxH,
      });

      for (let i = 0; i < workers.length; i += 1) {
        const w = workers[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        const rowCount = Math.min(cols, workers.length - row * cols);
        const thisRowW = rowCount * wCardW + (rowCount - 1) * cardGap;
        const rowStartX = centerX - thisRowW / 2;
        const node: FlowNode = {
          id: `n-${sIdx}-w${i}`,
          variant: "worker",
          title: clip(w.repo, 20),
          subtitle: `${w.llmCalls} LLM · ${w.toolCalls} 工具${w.durationMs ? ` · ${(w.durationMs / 1000).toFixed(1)}s` : ""}`,
          badge: w.status,
          seq: w.startSeq,
          source: w.source,
          x: rowStartX + col * (wCardW + cardGap),
          y: cursorY + boxPadTop + row * (wCardH + 12),
          w: wCardW,
          h: wCardH,
        };
        nodes.push(node);
        if (row === 0) entryNodes.push(node);
        if (row === rows - 1) exitNodes.push(node);
      }
      stageHeight = boxH;
    }

    const prevAnchor = stageAnchors[sIdx - 1];
    if (prevAnchor) {
      const fromList = prevAnchor.exitNodes;
      const toList = entryNodes;
      if (fromList.length === 1 && toList.length === 1) {
        const a = fromList[0];
        const b = toList[0];
        edgeSeq += 1;
        edges.push({
          id: `e-${edgeSeq}`,
          from: a.id,
          to: b.id,
          kind: "normal",
          path: `M ${a.x + a.w / 2} ${a.y + a.h} L ${b.x + b.w / 2} ${b.y}`,
        });
      } else if (fromList.length === 1 && toList.length > 1) {
        const a = fromList[0];
        const ax = a.x + a.w / 2;
        const ay = a.y + a.h;
        for (const b of toList) {
          const bx = b.x + b.w / 2;
          const by = b.y;
          const midY = ay + (by - ay) * 0.48;
          edgeSeq += 1;
          edges.push({
            id: `e-${edgeSeq}`,
            from: a.id,
            to: b.id,
            kind: "fanout",
            path: `M ${ax} ${ay} L ${ax} ${midY} L ${bx} ${midY} L ${bx} ${by}`,
          });
        }
      } else if (fromList.length > 1 && toList.length === 1) {
        const b = toList[0];
        const bx = b.x + b.w / 2;
        const by = b.y;
        for (const a of fromList) {
          const ax = a.x + a.w / 2;
          const ay = a.y + a.h;
          const midY = ay + (by - ay) * 0.55;
          edgeSeq += 1;
          edges.push({
            id: `e-${edgeSeq}`,
            from: a.id,
            to: b.id,
            kind: "fanin",
            path: `M ${ax} ${ay} L ${ax} ${midY} L ${bx} ${midY} L ${bx} ${by}`,
          });
        }
      } else {
        // Multi-to-multi convergence through center bus
        const busY =
          Math.max(...fromList.map((n) => n.y + n.h)) +
          (Math.min(...toList.map((n) => n.y)) - Math.max(...fromList.map((n) => n.y + n.h))) / 2;
        for (const a of fromList) {
          edgeSeq += 1;
          edges.push({
            id: `e-${edgeSeq}`,
            from: a.id,
            to: toList[0].id,
            kind: "fanin",
            path: `M ${a.x + a.w / 2} ${a.y + a.h} L ${a.x + a.w / 2} ${busY} L ${centerX} ${busY}`,
          });
        }
        for (const b of toList) {
          edgeSeq += 1;
          edges.push({
            id: `e-${edgeSeq}`,
            from: fromList[0].id,
            to: b.id,
            kind: "fanout",
            path: `M ${centerX} ${busY} L ${b.x + b.w / 2} ${busY} L ${b.x + b.w / 2} ${b.y}`,
          });
        }
      }
    }

    stageAnchors.push({ entryNodes, exitNodes, yMid: cursorY + stageHeight / 2 });
    cursorY += stageHeight + 34;
  }

  // Add curved ReAct loop-back indicator along the left gutter between consecutive rounds
  for (let i = 0; i < loopTargets.length; i += 1) {
    const loop = loopTargets[i];
    const fromAnchor = stageAnchors[loop.fromStageIdx];
    const toAnchor = stageAnchors[loop.toStageIdx];
    if (!fromAnchor || !toAnchor) continue;
    const fromNode = fromAnchor.exitNodes[0];
    const toNode = toAnchor.entryNodes[0];
    const gutterX = 24;
    const startX = fromNode.x;
    const startY = fromNode.y + fromNode.h / 2;
    const endX = toNode.x;
    const endY = toNode.y + toNode.h / 2;
    edgeSeq += 1;
    edges.push({
      id: `loop-${edgeSeq}`,
      from: fromNode.id,
      to: toNode.id,
      kind: "loop",
      label: loop.label,
      path: `M ${startX} ${startY} C ${gutterX} ${startY}, ${gutterX} ${endY}, ${endX} ${endY}`,
      labelX: gutterX + 4,
      labelY: (startY + endY) / 2,
    });
  }

  return {
    width: totalWidth,
    height: cursorY + 12,
    nodes,
    edges,
    waveBoxes,
  };
}

export function buildMermaidFlowchart(
  events: AgentXRayEvent[],
  run?: AgentXRayRunSummary | null,
): string {
  const { stages } = deriveStages(events, run);
  if (!stages.length) return 'flowchart TD\n  empty["暂无事件"]';

  const lines: string[] = ["flowchart TD"];
  let prevIds: string[] = [];

  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i];
    const currentIds: string[] = [];

    if (stage.kind === "single") {
      const id = `S${i}`;
      const src = stage.source
        ? ` [${shortSourceFile(stage.source.file)} :: ${stage.source.fn}]`
        : "";
      const text = escapeMermaid(`${stage.title}\\n${stage.subtitle}${src}`);
      if (stage.variant === "start" || stage.variant === "end") {
        lines.push(`  ${id}(["${text}"])`);
      } else if (stage.variant === "decision") {
        lines.push(`  ${id}{"${text}"}`);
      } else {
        lines.push(`  ${id}["${text}"]`);
      }
      currentIds.push(id);

      if (stage.guardrail) {
        const gid = `G${i}`;
        lines.push(`  ${gid}["护栏: ${escapeMermaid(stage.guardrail.title)}"]`);
        lines.push(`  ${id} -.->|护栏| ${gid}`);
      }
    } else if (stage.kind === "tools") {
      for (let t = 0; t < stage.items.length; t += 1) {
        const item = stage.items[t];
        const id = `T${i}_${t}`;
        const src = item.source
          ? ` [${shortSourceFile(item.source.file)} :: ${item.source.fn}]`
          : "";
        lines.push(
          `  ${id}["工具: ${escapeMermaid(item.title)}\\n${escapeMermaid(item.subtitle)}${escapeMermaid(src)}"]`,
        );
        currentIds.push(id);
      }
      if (stage.guardrail) {
        const gid = `G${i}`;
        lines.push(`  ${gid}["护栏: ${escapeMermaid(stage.guardrail.title)}"]`);
        lines.push(`  ${currentIds[currentIds.length - 1]} -.->|护栏| ${gid}`);
      }
    } else if (stage.kind === "wave") {
      lines.push(`  subgraph W${stage.wave}["Wave ${stage.wave} 并发 Sub-Agent"]`);
      for (let w = 0; w < stage.workers.length; w += 1) {
        const worker = stage.workers[w];
        const id = `W${stage.wave}_${w}`;
        lines.push(
          `    ${id}["${escapeMermaid(worker.repo)}\\n${worker.llmCalls} LLM · ${worker.toolCalls} 工具 · ${escapeMermaid(worker.status)}"]`,
        );
        currentIds.push(id);
      }
      lines.push("  end");
    }

    for (const p of prevIds) {
      for (const c of currentIds) {
        lines.push(`  ${p} --> ${c}`);
      }
    }
    prevIds = currentIds;
  }

  return lines.join("\n");
}

export function XRayFlowchart({
  events,
  run,
  compact = false,
  onJumpToSeq,
}: {
  events: AgentXRayEvent[];
  run?: AgentXRayRunSummary | null;
  compact?: boolean;
  onJumpToSeq: (seq: number) => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");
  const [copiedMermaid, setCopiedMermaid] = useState(false);
  const [showLegend, setShowLegend] = useState(false);

  const graph = useMemo(() => buildFlowGraph(events, run), [events, run]);
  const mermaidSource = useMemo(() => buildMermaidFlowchart(events, run), [events, run]);

  if (!events.length) {
    return <div className="xray-empty">当前档案暂无可串接的事件。</div>;
  }

  const selectedNode = graph.nodes.find((n) => n.id === selectedNodeId) ?? null;

  return (
    <section
      className={"xray-flow-card" + (compact ? " is-compact" : "")}
      aria-label="Agent 全链路事件流程图"
    >
      <div className="xray-flow-head">
        <div className="xray-card-head-left">
          <GitMerge size={13} />
          <strong>执行流程图</strong>
          <span className="xray-badge">{graph.nodes.length} 节点</span>
          {graph.waveBoxes.length > 0 ? (
            <span className="xray-badge is-ok">{graph.waveBoxes.length} 波并发</span>
          ) : null}
        </div>
        <div className="xray-flow-actions">
          <button
            type="button"
            className={"xray-mini-btn" + (showLegend ? " is-active" : "")}
            aria-expanded={showLegend}
            title="显示或隐藏节点图例"
            onClick={() => setShowLegend((v) => !v)}
          >
            <Info size={11} />
            <span>图例</span>
          </button>
          <div className="xray-segmented" role="group" aria-label="缩放流程图">
            <button
              type="button"
              aria-label="缩小流程图"
              onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
            >
              <ZoomOut size={11} />
            </button>
            <button type="button" onClick={() => setZoom(1)}>
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              aria-label="放大流程图"
              onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.15).toFixed(2))))}
            >
              <ZoomIn size={11} />
            </button>
          </div>
          <button
            type="button"
            className="xray-mini-btn"
            aria-label="复制 Mermaid 源码"
            title="复制 Mermaid 源码"
            onClick={() => {
              if (!navigator.clipboard?.writeText) return;
              void navigator.clipboard.writeText(mermaidSource).then(() => {
                setCopiedMermaid(true);
                window.setTimeout(() => setCopiedMermaid(false), 1600);
              });
            }}
          >
            {copiedMermaid ? <Check size={11} /> : <Copy size={11} />}
            <span>{copiedMermaid ? "已复制" : "Mermaid"}</span>
          </button>
        </div>
      </div>

      {showLegend ? (
        <div className="xray-flow-legend">
          <span className="xray-flow-legend-item is-start">起止</span>
          <span className="xray-flow-legend-item is-context">上下文组装</span>
          <span className="xray-flow-legend-item is-llm">LLM 推理</span>
          <span className="xray-flow-legend-item is-tool">工具执行</span>
          <span className="xray-flow-legend-item is-worker">Sub-Agent</span>
          <span className="xray-flow-legend-item is-guardrail">护栏拦截</span>
          <span className="xray-flow-legend-item is-ledger">证据账本</span>
          <span className="xray-flow-legend-item is-checkpoint">StateGraph 检查点</span>
          <span className="xray-flow-legend-item is-reflection">Critic 反思</span>
          <span className="xray-flow-legend-item is-memory">记忆 / 路由</span>
          <span className="xray-meta-inline">点击节点选中，双击直达原始事件</span>
        </div>
      ) : null}

      <div className="xray-flow-canvas">
        <svg
          className="xray-flow-svg"
          role="img"
          aria-label="Agent 事件流交互式 SVG 流程图"
          viewBox={`0 0 ${graph.width} ${graph.height}`}
          style={{
            width: `${Math.round(graph.width * zoom)}px`,
            height: `${Math.round(graph.height * zoom)}px`,
          }}
        >
          <defs>
            <marker
              id="xray-arrow-normal"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="xray-svg-arrow" />
            </marker>
            <marker
              id="xray-arrow-loop"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="xray-svg-arrow is-loop" />
            </marker>
            <marker
              id="xray-arrow-guard"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="xray-svg-arrow is-guardrail" />
            </marker>
          </defs>

          {graph.waveBoxes.map((box) => (
            <g key={box.id} className="xray-svg-wave-box">
              <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={10} />
              <text x={box.x + 12} y={box.y + 20} className="xray-svg-wave-label">
                {box.label}
              </text>
            </g>
          ))}

          {graph.edges.map((edge) => {
            const markerId =
              edge.kind === "loop"
                ? "url(#xray-arrow-loop)"
                : edge.kind === "guardrail"
                  ? "url(#xray-arrow-guard)"
                  : "url(#xray-arrow-normal)";
            return (
              <g key={edge.id} className={`xray-svg-edge is-${edge.kind}`}>
                <path d={edge.path} fill="none" markerEnd={markerId} />
                {edge.label && edge.labelX !== undefined && edge.labelY !== undefined ? (
                  <text
                    x={edge.labelX}
                    y={edge.labelY}
                    textAnchor={edge.kind === "loop" ? "start" : "middle"}
                    className="xray-svg-edge-label"
                  >
                    {edge.label}
                  </text>
                ) : null}
              </g>
            );
          })}

          {graph.nodes.map((node) => {
            const isSelected = node.id === selectedNodeId;
            const cx = node.x + node.w / 2;
            const cy = node.y + node.h / 2;
            const isDecision = node.variant === "decision";
            const isTerminal = node.variant === "start" || node.variant === "end";
            const diamondPoints = `${cx},${node.y} ${node.x + node.w},${cy} ${cx},${node.y + node.h} ${node.x},${cy}`;

            return (
              <g
                key={node.id}
                className={`xray-svg-node is-${node.variant}` + (isSelected ? " is-selected" : "")}
                role="button"
                tabIndex={0}
                aria-label={`${node.title} ${node.subtitle}`}
                onClick={() => setSelectedNodeId(node.id)}
                onDoubleClick={() => onJumpToSeq(node.seq)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setSelectedNodeId(node.id);
                  }
                }}
              >
                {isDecision ? (
                  <polygon points={diamondPoints} />
                ) : (
                  <>
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.w}
                      height={node.h}
                      rx={isTerminal ? 12 : 8}
                    />
                    {!isTerminal ? (
                      <rect
                        className="xray-svg-node-accent"
                        x={node.x + 1}
                        y={node.y + 8}
                        width={3}
                        height={Math.max(12, node.h - 16)}
                        rx={1.5}
                      />
                    ) : null}
                  </>
                )}
                <text
                  x={cx}
                  y={node.y + (isDecision ? 24 : 23)}
                  textAnchor="middle"
                  className="xray-svg-node-title"
                >
                  {node.title}
                </text>
                <text
                  x={cx}
                  y={node.y + (isDecision ? 40 : 41)}
                  textAnchor="middle"
                  className="xray-svg-node-sub"
                >
                  {node.subtitle}
                </text>
                {node.source && !isDecision ? (
                  <text
                    x={cx}
                    y={node.y + node.h - 7}
                    textAnchor="middle"
                    className="xray-svg-node-src"
                  >
                    {clip(`${shortSourceFile(node.source.file)} ▸ ${node.source.fn}`, 34)}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode ? (
        <div className="xray-flow-selection-bar">
          <div className="xray-card-head-left">
            <code className="xray-seq">#{String(selectedNode.seq).padStart(3, "0")}</code>
            <strong>{selectedNode.title}</strong>
            <span className="xray-meta-inline">{selectedNode.subtitle}</span>
            {selectedNode.source ? <XRaySourceBadge source={selectedNode.source} compact /> : null}
          </div>
          <button
            type="button"
            className="xray-mini-btn is-primary"
            onClick={() => onJumpToSeq(selectedNode.seq)}
          >
            定位到事件 #{selectedNode.seq}
          </button>
        </div>
      ) : null}
    </section>
  );
}
