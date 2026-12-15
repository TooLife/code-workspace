import type { ManagedCliRun, ManagedCliStructuredEvent } from "../api/local.ts";

export type NarrativeToolCall = {
  id: string;
  seq: number;
  toolName: string;
  target: string;
  filePath?: string;
  inputDetail?: string;
  resultSummary?: string;
  resultDetail?: string;
  status: "running" | "ok" | "error";
};

export type NarrativeToolGroup = {
  kind: "tool_group";
  id: string;
  tools: NarrativeToolCall[];
  summary: string;
  breakdown: string;
  errorCount: number;
  recovered: boolean;
  hasRunning: boolean;
};

export type NarrativeBlock =
  | {
      kind: "thinking";
      id: string;
      summary: string;
      detail: string;
    }
  | {
      kind: "stage";
      id: string;
      stageIndex: number;
      text: string;
      summary: string;
    }
  | NarrativeToolGroup
  | {
      kind: "status";
      id: string;
      text: string;
    }
  | {
      kind: "error";
      id: string;
      text: string;
      detail?: string;
    };

export type CliNarrativeStats = {
  totalTools: number;
  thinkingCount: number;
  stageCount: number;
  errorCount: number;
  toolBreakdown: string;
  singleToolSummary?: string;
};

export type CliNarrativeModel = {
  blocks: NarrativeBlock[];
  activeCall: NarrativeToolCall | null;
  stats: CliNarrativeStats;
};

const READ_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "list",
  "find",
  "search",
  "view",
  "cat",
  "ripgrep",
]);
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "patch", "replace", "notebookedit"]);
const SHELL_TOOLS = new Set(["bash", "shell", "terminal", "exec", "command", "run"]);

function normalizeText(value?: string): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

function cleanToolTarget(event: ManagedCliStructuredEvent, toolName: string): string {
  const raw = (event.summary || event.filePath || event.detail || toolName).trim();
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = raw.replace(new RegExp(`^${escaped}\\s*[·:：-]\\s*`, "i"), "").trim();
  return stripped || event.filePath || raw;
}

function formatBreakdown(tools: NarrativeToolCall[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const key = tool.toolName || "Tool";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, 3).map(([name, count]) => `${name} ×${count}`);
  if (sorted.length > 3) top.push(`+${sorted.length - 3} 类`);
  return top.join(" · ");
}

function classifyGroupLabel(tools: NarrativeToolCall[]): string {
  const lowered = tools.map((item) => item.toolName.toLowerCase());
  if (lowered.some((name) => EDIT_TOOLS.has(name))) return "编辑代码";
  if (lowered.every((name) => READ_TOOLS.has(name))) return "检索与读取";
  if (lowered.every((name) => SHELL_TOOLS.has(name))) return "执行命令";
  return "执行工具";
}

function finalizeToolGroup(id: string, tools: NarrativeToolCall[]): NarrativeToolGroup {
  const errorCount = tools.filter((item) => item.status === "error").length;
  const hasRunning = tools.some((item) => item.status === "running");
  const lastCompleted = [...tools].reverse().find((item) => item.status !== "running");
  const recovered = errorCount > 0 && lastCompleted?.status === "ok";
  const single = tools.length === 1 ? tools[0] : null;
  const summary = single
    ? `${single.toolName} · ${single.target}`
    : `${classifyGroupLabel(tools)} · ${tools.length} 次工具`;
  const breakdown = single ? "" : formatBreakdown(tools);
  return {
    kind: "tool_group",
    id,
    tools,
    summary,
    breakdown,
    errorCount,
    recovered,
    hasRunning,
  };
}

/**
 * 将 Tier 1 结构化事件流按「思考 → 配对归组工具 → 阶段性结论」提炼为叙事时间线，
 * 避免原始 tool_result 刷屏，并对终态与 finalSummary 重复的末条文本自动去重。
 */
export function buildCliNarrative(run: ManagedCliRun): CliNarrativeModel {
  const isRunning = run.status === "running";
  const blocks: NarrativeBlock[] = [];
  const toolById = new Map<string, NarrativeToolCall>();
  const pendingQueue: NarrativeToolCall[] = [];
  const allTools: NarrativeToolCall[] = [];

  let currentTools: NarrativeToolCall[] = [];
  let currentGroupSeq = 0;
  let stageCounter = 0;

  function flushTools() {
    if (!currentTools.length) return;
    blocks.push(finalizeToolGroup(`tg-${run.runId}-${currentGroupSeq}`, currentTools));
    currentTools = [];
  }

  for (const event of run.events) {
    if (event.kind === "session_init" || event.kind === "result") {
      continue;
    }

    if (event.kind === "tool_use") {
      if (!currentTools.length) currentGroupSeq = event.seq;
      const toolName = event.toolName || "Tool";
      const target = cleanToolTarget(event, toolName);
      const call: NarrativeToolCall = {
        id: event.toolId || `seq-${event.seq}`,
        seq: event.seq,
        toolName,
        target,
        ...(event.filePath ? { filePath: event.filePath } : {}),
        ...(event.detail ? { inputDetail: event.detail } : {}),
        status: "running",
      };
      currentTools.push(call);
      allTools.push(call);
      if (event.toolId) toolById.set(event.toolId, call);
      pendingQueue.push(call);
      continue;
    }

    if (event.kind === "tool_result") {
      let matched = event.toolId ? toolById.get(event.toolId) : undefined;
      if (!matched) {
        matched = pendingQueue.find((item) => item.status === "running");
      }
      if (matched) {
        matched.status = event.isError ? "error" : "ok";
        matched.resultSummary = event.summary;
        if (event.detail) matched.resultDetail = event.detail;
      } else {
        if (!currentTools.length) currentGroupSeq = event.seq;
        const toolName = event.toolName || "工具";
        const fallback: NarrativeToolCall = {
          id: event.toolId || `res-${event.seq}`,
          seq: event.seq,
          toolName,
          target: cleanToolTarget(event, toolName),
          resultSummary: event.summary,
          ...(event.detail ? { resultDetail: event.detail } : {}),
          status: event.isError ? "error" : "ok",
        };
        currentTools.push(fallback);
        allTools.push(fallback);
      }
      continue;
    }

    flushTools();

    if (event.kind === "thinking") {
      const detail = (event.detail || event.summary || "").trim();
      if (!detail) continue;
      blocks.push({
        kind: "thinking",
        id: `th-${run.runId}-${event.seq}`,
        summary: event.summary || detail.slice(0, 120),
        detail,
      });
      continue;
    }

    if (event.kind === "assistant_text") {
      const text = (event.detail || event.summary || "").trim();
      if (!text) continue;
      stageCounter += 1;
      blocks.push({
        kind: "stage",
        id: `st-${run.runId}-${event.seq}`,
        stageIndex: stageCounter,
        text,
        summary: event.summary || text.slice(0, 140),
      });
      continue;
    }

    if (event.kind === "status") {
      const text = (event.summary || event.detail || "").trim();
      if (!text) continue;
      blocks.push({
        kind: "status",
        id: `sy-${run.runId}-${event.seq}`,
        text,
      });
      continue;
    }

    if (event.kind === "error") {
      const text = (event.summary || event.detail || "").trim();
      if (!text) continue;
      if (!isRunning && run.error && normalizeText(run.error) === normalizeText(text)) {
        continue;
      }
      blocks.push({
        kind: "error",
        id: `er-${run.runId}-${event.seq}`,
        text,
        ...(event.detail && event.detail !== text ? { detail: event.detail } : {}),
      });
    }
  }

  flushTools();

  // 如果本轮已结束，将未收到 tool_result 的调用收口为终态，避免图标常转
  if (!isRunning) {
    for (const tool of allTools) {
      if (tool.status === "running") {
        tool.status = run.status === "failed" ? "error" : "ok";
      }
    }
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block.kind === "tool_group") {
        blocks[i] = finalizeToolGroup(block.id, block.tools);
      }
    }
  }

  // 终态且存在 finalSummary 时，去掉与 finalSummary 重复的最后一条阶段进展
  const normalizedFinal = normalizeText(run.finalSummary);
  if (!isRunning && normalizedFinal) {
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const candidate = blocks[i];
      if (candidate.kind !== "stage") continue;
      const normalizedStage = normalizeText(candidate.text);
      if (
        normalizedStage === normalizedFinal ||
        (normalizedStage.length >= 24 && normalizedFinal.includes(normalizedStage))
      ) {
        blocks.splice(i, 1);
      }
      break;
    }
  }

  // 运行中：将末尾正在执行的单个工具提升为尾部实时状态行，避免重复显示空组
  let activeCall: NarrativeToolCall | null = null;
  if (isRunning) {
    const lastBlock = blocks[blocks.length - 1];
    if (lastBlock && lastBlock.kind === "tool_group") {
      const runningInTail = lastBlock.tools.filter((item) => item.status === "running");
      if (runningInTail.length === 1) {
        activeCall = runningInTail[0];
        const remaining = lastBlock.tools.filter((item) => item !== activeCall);
        if (remaining.length === 0) {
          blocks.pop();
        } else {
          blocks[blocks.length - 1] = finalizeToolGroup(lastBlock.id, remaining);
        }
      } else if (runningInTail.length > 1) {
        activeCall = runningInTail[runningInTail.length - 1];
      }
    }
  }

  // 重新编排剩余阶段进展序号
  let renumber = 0;
  for (const block of blocks) {
    if (block.kind === "stage") {
      renumber += 1;
      block.stageIndex = renumber;
    }
  }

  const thinkingCount = blocks.filter((item) => item.kind === "thinking").length;
  const stageCount = renumber;
  const errorCount =
    allTools.filter((item) => item.status === "error").length +
    blocks.filter((item) => item.kind === "error").length;

  return {
    blocks,
    activeCall,
    stats: {
      totalTools: allTools.length,
      thinkingCount,
      stageCount,
      errorCount,
      toolBreakdown: allTools.length > 0 ? formatBreakdown(allTools) : "",
      singleToolSummary:
        allTools.length === 1 ? `${allTools[0].toolName} · ${allTools[0].target}` : undefined,
    },
  };
}

export function buildProcessSummaryLabel(stats: CliNarrativeStats): {
  lead: string;
  meta: string;
} {
  if (stats.totalTools === 1 && stats.thinkingCount === 0 && stats.stageCount === 0) {
    return {
      lead: `已执行 1 次工具 · ${stats.singleToolSummary || ""}`,
      meta: stats.errorCount > 0 ? `${stats.errorCount} 次异常` : "",
    };
  }
  const lead =
    stats.thinkingCount > 0 && stats.totalTools > 0
      ? `已思考并执行 ${stats.totalTools} 次工具`
      : stats.totalTools > 0
        ? `已执行 ${stats.totalTools} 次工具`
        : stats.stageCount > 0
          ? `共 ${stats.stageCount} 个阶段进展`
          : `已思考 ${stats.thinkingCount} 步`;

  const metaParts: string[] = [];
  if (stats.toolBreakdown) metaParts.push(stats.toolBreakdown);
  if (stats.stageCount > 0 && stats.totalTools > 0) metaParts.push(`${stats.stageCount} 阶段进展`);
  if (stats.errorCount > 0) metaParts.push(`${stats.errorCount} 次异常`);
  return { lead, meta: metaParts.join(" · ") };
}
