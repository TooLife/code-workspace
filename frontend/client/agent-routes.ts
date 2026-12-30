import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  buildUserMultimodalContent,
  CHAT_HISTORY_WINDOW,
  compactConversationHistory,
  createFlightRecorder,
  createRoleSettingsResolver,
  defaultManagedCliRunner,
  defaultWorkerSessionManager,
  deleteLongTermMemory,
  estimateTokens,
  evaluateCompactionNeed,
  extractDurableMemoriesFromCompaction,
  FileCheckpointer,
  formatAttachmentVisionText,
  formatCompactedMemoryBlock,
  formatLongTermMemoryBlock,
  generateTopicDigest,
  isLikelyTextOnlyModel,
  LazyInterruptFileCheckpointer,
  loadLongTermMemories,
  normalizeWorkerPermissionMode,
  recallLongTermMemories,
  refineSessionTitleFromProposals,
  resolveAiSettingsForRole,
  resolveModelContextLimit,
  resolveWorkerAgentId,
  runChatAgentTurn,
  saveLongTermMemory,
  summarizeSessionTitle,
  type ChatActionProposal,
  type ChatAgentGraphState,
  type ChatAgentStep,
  type ChatAgentTool,
  type ChatAgentTurnUsage,
  type ChatAttachmentMeta,
  type ChatMessageContent,
  type ChatStreamEvent,
  type ChatSubAgentMeta,
  type CompactableMessage,
  type FlightRecorder,
  type HydratedImageAttachment,
  type LongTermMemoryKind,
  type OrchestrationManager,
  type PublicOrchestrationBatch,
  type TopicEntityType,
  type TopicSourceSession,
  type ToolApprovalResolution,
  type UpdateManager,
  type WorkerAgentId,
  type WorkerPermissionMode,
} from "./runtime/index.ts";
import type { FastifyInstance } from "fastify";
import {
  AttachmentVisionCoordinator,
  fetchAttachmentAsDataUrl,
  fetchAttachmentByIdAsDataUrl,
  isDistinctVisionRoute,
  sanitizeAttachmentIds,
} from "./agent-attachments.ts";
import { clientBackendFetch } from "./api-client.ts";
import { buildChatAgentSystemPromptParts, createChatAgentTools } from "./agent-tools.ts";
import { createAgentTurnManager, writeSse, type AgentTurnManager } from "./agent-turn-runner.ts";
import { readWorkerSessionHeartbeat } from "./agent-workflow-tools.ts";
import {
  apiJson,
  executeSingleAction,
  executeTaskPlan,
  formatActionCardsForHistory,
  isSingleActionIntent,
  sanitizeActionCardPayloadForPersist,
  type ActionCardDto,
  type ActionExecuteRequestBody,
} from "./agent-action-executor.ts";
import { resolveApiOrigin } from "./api-client.ts";
import { buildMcpChatTools } from "./mcp-routes.ts";
import type { PipelineWatcherManager } from "./pipeline-watcher.ts";
import { DECLARATIVE_TOOL_CATALOG } from "./skills/declarative-runner.ts";
import { isWorkerConflictingAnalysisSkill } from "./skills/defaults.ts";
import { buildSkillIndexPrompt } from "./skills/registry.ts";
import {
  getSkillDocument,
  getSkillJob,
  isSkillBlockedByTeamMode,
  isSkillDisabled,
  isSkillRunnableIsolated,
  listActiveSkillSummaries,
  listRunnableIsolatedSkillIds,
  startSkillChatJob,
} from "./skills/runner.ts";
import {
  buildEffectiveWorkerAgentOverrides,
  isTeamModeEnabled,
  readState,
  stateDirectory,
  writeState,
  type ClientState,
} from "./state.ts";

const DETERMINISTIC_LOCAL_SKILLS = new Set([
  "upgrade",
  "config-user",
  "team-sync",
  "handoff",
  "watch-deploy",
]);

type MentionInput = {
  type: "requirement" | "repository" | "workspace" | "release" | "member";
  id: string;
  label: string;
};

type WorkerRoutingInput = {
  agents: WorkerAgentId[];
  permissionMode: WorkerPermissionMode;
  autoDispatch: boolean;
};

type PageContextInput = {
  path?: string;
  workspace_id?: string;
  requirement_id?: string;
  release_id?: string;
  repository_id?: string;
};

function sanitizeWorkerRouting(
  raw?: {
    agents?: unknown;
    permission_mode?: unknown;
    auto_dispatch?: unknown;
  } | null,
): WorkerRoutingInput {
  if (!raw || typeof raw !== "object") {
    return { agents: [], permissionMode: "edit", autoDispatch: false };
  }
  const agents: WorkerAgentId[] = [];
  if (Array.isArray(raw.agents)) {
    for (const entry of raw.agents) {
      const id = resolveWorkerAgentId(entry);
      if (id && !agents.includes(id)) agents.push(id);
    }
  }
  return {
    agents,
    permissionMode: normalizeWorkerPermissionMode(raw.permission_mode),
    autoDispatch: Boolean(raw.auto_dispatch),
  };
}

function formatWorkerRoutingDirective(routing: WorkerRoutingInput, state: ClientState): string {
  if (!routing.agents.length) return "";
  const catalog = defaultWorkerSessionManager.detectCatalog(
    buildEffectiveWorkerAgentOverrides(state),
  );
  const byId = new Map(catalog.map((item) => [item.agentId, item]));
  const engineLines = routing.agents.map((id) => {
    const info = byId.get(id);
    const transportText =
      info?.activeTransport === "acp"
        ? "ACP 双向协议"
        : info?.activeTransport === "stream_json"
          ? "Stream-JSON 通道"
          : info?.activeTransport === "desktop_handoff"
            ? "桌面 App 透明交接"
            : "当前本机未检测到可用安装";
    return `- \`${id}\`（${info?.displayName || id} · 当前通道：${transportText}）`;
  });
  return [
    "【Supervisor → Worker 编排执行指令（本轮已启用外部 Worker 引擎）】",
    "当前对话作为 Supervisor（主控大脑），用户已在输入框明确指定由以下本机 Worker 引擎执行落地任务：",
    ...engineLines,
    `默认权限档位：\`${routing.permissionMode}\`${routing.autoDispatch ? "；用户已开启「Supervisor 拆解后免确认自动启动」（若存在 auto 权限任务将自动降级保留人工确认）" : ""}。`,
    "执行要求：",
    "1. **全场景派发**：凡涉及仓库源码调研、工程结构摸底、输出开发文档、技术方案设计（可用 `plan` 档位）或代码编写/修改/测试（`edit`/`auto` 档位），一律先做轻量元数据定位后调用 `propose_dispatch_workers` 派发给上方用户选中的 Worker 引擎，并在每个 worker 项明确填写 `agent_id` 与 `permission_mode`；若选择了多个引擎，可按仓库/角色拆分为并行或 DAG 接力任务。",
    "2. **禁止抢活替代**：除纯概念闲聊或简单系统设置外，严禁主控自己输出大段源码调研/开发文档或手工代码来替代派发 Worker，也不得用内置分析 Skill 替代用户指定的外部 Worker。",
    '3. **缺 Workspace 自动一步编排出卡**：先用只读工具（`list_workspaces` / `search_requirements` / `list_repositories`）确认目标 Workspace 是否已在当前电脑挂载；若目标仓库尚无已挂载的本地 Workspace，**禁止停在口头追问**，直接调用 `propose_task_plan` 一步编排两步卡：`t1`（`propose_create_workspace`，`kind: "local"`）→ `t2`（`propose_dispatch_workers`，`workspace: "$task:t1.id"`，延迟编译并派发给用户选中的 Worker）。仅当连目标仓库都未明确时才简明追问。',
  ].join("\n");
}

function summarizeSubAgentArtifact(markdown: string): string {
  const clean = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
}

/**
 * 将隔离执行的 Sub-Agent（内置隔离 Skill / 仓级分析）内部几十上百步收敛为单条 `kind: "sub_agent"` 聚合步骤：
 * - 主对话仅展示紧凑的 Sub-Agent 产物卡片（标题、引擎、状态、计数与一句话摘要），不再平铺内部工具调用刷屏；
 * - 完整思考链与工具明细留在本机 `FlightRecorder`（由 `run_id` 关联），用户点击卡片时在右侧抽屉按需查看。
 */
function createSubAgentStepAggregator(options: {
  stepId: string;
  title: string;
  subtitle: string;
  engine: string;
  target?: string;
  subAgentId: string;
  runId?: string;
  emitStep: (event: "step_start" | "step_update" | "step_done", step: ChatAgentStep) => void;
}) {
  const startedAt = Date.now();
  const seenToolIds = new Set<string>();
  const seenSubWorkerIds = new Set<string>();
  let latestStage = "正在启动独立 Sub-Agent…";
  let lastEmitAt = 0;

  const buildStep = (
    status: "running" | "completed" | "error",
    extra?: { summary?: string; artifactPreview?: string },
  ): ChatAgentStep => {
    const meta: ChatSubAgentMeta = {
      source: "skill",
      sub_agent_id: options.subAgentId,
      ...(options.runId ? { run_id: options.runId } : {}),
      engine: options.engine,
      ...(options.target ? { target: options.target } : {}),
      stats: {
        tool_calls: seenToolIds.size,
        ...(seenSubWorkerIds.size > 0 ? { sub_workers: seenSubWorkerIds.size } : {}),
      },
      ...(extra?.artifactPreview ? { artifact_preview: extra.artifactPreview } : {}),
    };
    const statBrief = [
      seenToolIds.size > 0 ? `${seenToolIds.size} 次工具调用` : "",
      seenSubWorkerIds.size > 0 ? `${seenSubWorkerIds.size} 个子仓分析` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const summary =
      extra?.summary ||
      (status === "running"
        ? statBrief
          ? `${latestStage}（${statBrief}）`
          : latestStage
        : statBrief || "独立执行完成");
    return {
      id: options.stepId,
      kind: "sub_agent",
      title: options.title,
      subtitle: options.subtitle,
      tool_name: options.engine,
      duration_ms: Math.max(0, Date.now() - startedAt),
      status,
      summary,
      detail: "",
      sub_agent: meta,
    };
  };

  options.emitStep("step_start", buildStep("running"));

  const trackInternal = (step: ChatAgentStep, forceEmit = false) => {
    if (step.kind === "tool" || step.kind === "mcp") {
      seenToolIds.add(step.id);
    }
    const isSubWorkerStep =
      step.tool_name === "analyze_repos" ||
      step.title.includes("Sub-Agent") ||
      step.id.includes("worker");
    if (isSubWorkerStep) {
      seenSubWorkerIds.add(step.id);
    }
    const titleText = step.title?.trim() || "";
    const summaryText = step.summary?.trim() || "";
    const nextStage =
      titleText && summaryText && summaryText !== titleText
        ? `${titleText} · ${summaryText}`
        : titleText || summaryText;
    if (nextStage) {
      latestStage = nextStage.length > 140 ? `${nextStage.slice(0, 139)}…` : nextStage;
    }
    const isMilestone =
      forceEmit || isSubWorkerStep || summaryText.includes("达预算") || step.status === "error";
    const now = Date.now();
    if (isMilestone || now - lastEmitAt >= 240) {
      lastEmitAt = now;
      options.emitStep("step_update", buildStep("running"));
    }
  };

  return {
    onStepStart: (step: ChatAgentStep) => trackInternal(step, seenToolIds.size === 0),
    onStepUpdate: (step: ChatAgentStep) => trackInternal(step, false),
    onStepDone: (step: ChatAgentStep) => trackInternal(step, false),
    finish: (result: { status: "completed" | "error"; markdown?: string; error?: string }) => {
      const artifactPreview =
        result.status === "completed" && result.markdown
          ? summarizeSubAgentArtifact(result.markdown)
          : undefined;
      const summary =
        result.status === "error"
          ? result.error || "Sub-Agent 执行失败"
          : seenToolIds.size > 0
            ? `已完成 · ${seenToolIds.size} 次工具调用${
                seenSubWorkerIds.size > 0 ? ` · ${seenSubWorkerIds.size} 个子仓` : ""
              }`
            : "已完成独立执行";
      const doneStep = buildStep(result.status, { summary, artifactPreview });
      options.emitStep("step_done", doneStep);
      return doneStep;
    },
  };
}

function formatActiveBatchesContext(batches: PublicOrchestrationBatch[]): string {
  if (!batches.length) return "";
  const lines: string[] = ["【当前会话关联的下游 Worker 编排血缘态】"];
  for (const batch of batches.slice(0, 3)) {
    lines.push(
      `- 批次 \`${batch.batchId}\`「${batch.title}」（状态：${batch.status} · Workspace：${batch.workspaceSlug || batch.workspaceId}）`,
    );
    for (const w of batch.workers) {
      const planStat = w.livePlanEntries?.length
        ? ` · Plan ${w.livePlanEntries.filter((e) => e.status === "completed").length}/${w.livePlanEntries.length}`
        : "";
      const summary = w.workerSummary?.summary
        ? ` · 摘要：${w.workerSummary.summary.replace(/\s+/g, " ").slice(0, 140)}`
        : "";
      lines.push(
        `  · [${w.taskKey}] ${w.title}（引擎：${w.agentId || w.tool}${w.transport ? `/${w.transport}` : ""} · 状态：${w.status}${planStat}${summary}）`,
      );
    }
    const pendingDecisions = batch.decisions.filter((d) => d.status === "pending");
    for (const d of pendingDecisions) {
      lines.push(
        `  · [待拍板 Decision Gate] decision_id=\`${d.decisionId}\` · 来自「${d.workerTitle}」：${d.question}${d.options?.length ? `（可选：${d.options.join(" / ")}）` : ""}`,
      );
    }
  }
  lines.push(
    "若用户本轮发言是在回答上述待拍板 Decision Gate（含 ACP 权限审批），请立即调用 `answer_worker_decision(decision_id, answer)` 唤醒挂起中的 Worker。",
  );
  return lines.join("\n");
}

function formatPageContextHint(
  page?: PageContextInput | null,
  mentions: MentionInput[] = [],
): string {
  if (!page || typeof page !== "object") return "";
  const mentionedIds = new Set(mentions.map((m) => `${m.type}:${m.id}`));
  const items: string[] = [];
  if (page.workspace_id && !mentionedIds.has(`workspace:${page.workspace_id}`)) {
    items.push(`当前浏览 Workspace ID：\`${page.workspace_id}\``);
  }
  if (page.requirement_id && !mentionedIds.has(`requirement:${page.requirement_id}`)) {
    items.push(`当前浏览需求 ID：\`${page.requirement_id}\``);
  }
  if (page.release_id && !mentionedIds.has(`release:${page.release_id}`)) {
    items.push(`当前浏览版本 ID：\`${page.release_id}\``);
  }
  if (page.repository_id && !mentionedIds.has(`repository:${page.repository_id}`)) {
    items.push(`当前浏览仓库 ID：\`${page.repository_id}\``);
  }
  if (!items.length) return "";
  return `【用户当前所在页面上下文（未显式 @ 时可作为默认操作目标参考）】\n${items.join("；")}`;
}

type ChatMessageDto = {
  id: string;
  seq?: number;
  role: "user" | "assistant";
  content_md: string;
  action_cards?: ActionCardDto[];
  attachments?: ChatAttachmentMeta[];
};

type ChatSessionDto = {
  id: string;
  title: string;
  summary_md?: string;
  summary_upto_seq?: number;
  compacted_at?: string | null;
  messages: ChatMessageDto[];
};

function todayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatMentionsContext(mentions: MentionInput[]): string {
  if (!mentions.length) return "";
  return mentions
    .map((item) =>
      item.type === "member"
        ? `- [member] ${item.label} (owner_slug: ${item.id})`
        : `- [${item.type}] ${item.label} (id: ${item.id})`,
    )
    .join("\n");
}

/**
 * 预内联用户 `@mention` 实体的轻量元数据（挂载仓库、本机目录状态、关联需求/版本），
 * 让主 Agent 首轮无需重复调用 `search_requirements` / `list_workspaces` 即可直接定位目标，节省首轮往返与 Token。
 */
async function buildEnrichedMentionsContext(
  apiOrigin: string,
  state: ClientState,
  mentions: MentionInput[],
): Promise<string> {
  if (!mentions.length) return "";
  const capped = mentions.slice(0, 6);
  const needsRepoAliasLookup = capped.some((m) => m.type === "workspace");
  let repoAliasById: Map<string, string> | null = null;
  const ensureRepoAliases = async (): Promise<Map<string, string>> => {
    if (repoAliasById) return repoAliasById;
    repoAliasById = new Map();
    const res = await apiJson<{ items?: Array<{ id: string; alias: string }> }>(
      apiOrigin,
      "/api/repositories?page=1&page_size=200",
    ).catch(() => ({ ok: false as const, status: 0, body: undefined }));
    if (res.ok && Array.isArray(res.body?.items)) {
      for (const r of res.body.items) {
        if (r?.id && r?.alias) repoAliasById.set(r.id, r.alias);
      }
    }
    return repoAliasById;
  };
  if (needsRepoAliasLookup) {
    await ensureRepoAliases();
  }

  const lines = await Promise.all(
    capped.map(async (item) => {
      if (item.type === "member") {
        return `- [member] ${item.label} (owner_slug: ${item.id})`;
      }
      const base = `- [${item.type}] ${item.label} (id: ${item.id})`;
      try {
        if (item.type === "workspace") {
          const res = await apiJson<{
            id: string;
            slug?: string;
            kind?: string;
            requirement_id?: string | null;
            repositories?: Array<{ repository_id: string; branch?: string }>;
          }>(apiOrigin, `/api/workspaces/${encodeURIComponent(item.id)}`);
          if (!res.ok || !res.body) return base;
          const ws = res.body;
          const mount = state.mounts?.[ws.id];
          const mounted = Boolean(mount?.directory);
          const aliasMap = await ensureRepoAliases();
          const repoTexts = (ws.repositories ?? []).map((entry) => {
            const alias = aliasMap.get(entry.repository_id) || entry.repository_id;
            return entry.branch ? `${alias}@${entry.branch}` : alias;
          });
          const extras = [
            ws.slug ? `slug=${ws.slug}` : "",
            ws.kind ? `kind=${ws.kind}` : "",
            `mounted=${mounted}`,
            mount?.directory ? `dir=${mount.directory}` : "",
            ws.requirement_id ? `requirement_id=${ws.requirement_id}` : "",
            repoTexts.length ? `repos=[${repoTexts.join(", ")}]` : "",
          ].filter(Boolean);
          return extras.length ? `${base} · ${extras.join(" | ")}` : base;
        }
        if (item.type === "requirement") {
          const res = await apiJson<{
            id: string;
            key?: string;
            title?: string;
            release_id?: string | null;
            workspace_id?: string | null;
            archived_at?: string | null;
            cancelled_at?: string | null;
          }>(apiOrigin, `/api/requirements/${encodeURIComponent(item.id)}`);
          if (!res.ok || !res.body) return base;
          const req = res.body;
          const extras = [
            req.key ? `key=${req.key}` : "",
            req.cancelled_at
              ? "status=cancelled"
              : req.archived_at
                ? "status=archived"
                : "status=active",
            req.release_id ? `release_id=${req.release_id}` : "",
            req.workspace_id ? `workspace_id=${req.workspace_id}` : "",
          ].filter(Boolean);
          return extras.length ? `${base} · ${extras.join(" | ")}` : base;
        }
        if (item.type === "repository") {
          const res = await apiJson<{
            id: string;
            alias?: string;
            commit_compare_branch?: string;
          }>(apiOrigin, `/api/repositories/${encodeURIComponent(item.id)}`);
          if (!res.ok || !res.body) return base;
          const repo = res.body;
          const localPath = state.repositoryPaths?.[repo.id];
          const extras = [
            repo.alias ? `alias=${repo.alias}` : "",
            repo.commit_compare_branch ? `base=${repo.commit_compare_branch}` : "",
            localPath ? `local_path=${localPath}` : "",
          ].filter(Boolean);
          return extras.length ? `${base} · ${extras.join(" | ")}` : base;
        }
        if (item.type === "release") {
          const res = await apiJson<{
            id: string;
            name?: string;
            release_date?: string;
            archived_at?: string | null;
          }>(apiOrigin, `/api/releases/${encodeURIComponent(item.id)}`);
          if (!res.ok || !res.body) return base;
          const rel = res.body;
          const extras = [
            rel.name ? `name=${rel.name}` : "",
            rel.release_date ? `date=${rel.release_date}` : "",
            `archived=${Boolean(rel.archived_at)}`,
          ].filter(Boolean);
          return extras.length ? `${base} · ${extras.join(" | ")}` : base;
        }
      } catch {
        // graceful fallback to plain mention line
      }
      return base;
    }),
  );
  if (mentions.length > capped.length) {
    lines.push(formatMentionsContext(mentions.slice(capped.length)));
  }
  return lines.join("\n");
}

function clampText(value: string, max: number): string {
  if (value.length <= max) return value;
  return max > 1 ? value.slice(0, max - 1) + "…" : value.slice(0, max);
}

function sanitizeMentions(mentions: MentionInput[]): MentionInput[] {
  return mentions.map((item) => ({
    ...item,
    label: clampText(String(item.label || ""), 200),
  }));
}

function sanitizeSteps(steps: ChatAgentStep[]): ChatAgentStep[] {
  return steps.map((step) => ({
    ...step,
    title: clampText(String(step.title || ""), 200),
    subtitle: clampText(String(step.subtitle || ""), 200),
    ...(step.tool_name !== undefined ? { tool_name: clampText(String(step.tool_name), 120) } : {}),
    ...(step.server_name !== undefined
      ? { server_name: clampText(String(step.server_name), 120) }
      : {}),
  }));
}

function sanitizeActionCards(proposals: ChatActionProposal[]) {
  return proposals.map((proposal) => ({
    intent: proposal.intent,
    title: clampText(String(proposal.title || ""), 200),
    payload: sanitizeActionCardPayloadForPersist(proposal.intent, proposal.payload),
    preview: proposal.preview,
  }));
}

function formatValidationDetails(details: unknown): string {
  if (!Array.isArray(details) || !details.length) return "";
  const parts: string[] = [];
  for (const item of details.slice(0, 3)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { loc?: unknown; msg?: unknown; input?: unknown };
    const loc = Array.isArray(rec.loc) ? rec.loc.map(String).join(".") : "";
    const msg = typeof rec.msg === "string" ? rec.msg.trim() : "";
    const input =
      rec.input !== undefined && (typeof rec.input === "string" || typeof rec.input === "number")
        ? ` [收到: ${String(rec.input).slice(0, 60)}]`
        : "";
    if (loc && msg) parts.push(`${loc}: ${msg}${input}`);
    else if (msg) parts.push(`${msg}${input}`);
  }
  return parts.join("；");
}

function extractApiError(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const obj = body as { message?: unknown; detail?: unknown; details?: unknown };
    const detailText = formatValidationDetails(obj.details);
    if (typeof obj.message === "string" && obj.message.trim()) {
      const base = obj.message.trim();
      return detailText ? `${base}（${detailText}）` : base;
    }
    if (typeof obj.detail === "string" && obj.detail.trim()) {
      return obj.detail.trim();
    }
    if (detailText) return `${fallback}（${detailText}）`;
  }
  return fallback;
}

class AgentApiError extends Error {
  readonly diagnostic: Record<string, unknown>;

  constructor(message: string, diagnostic: Record<string, unknown>) {
    super(message);
    this.name = "AgentApiError";
    this.diagnostic = diagnostic;
  }
}

function buildFailureDiagnostic(failure: unknown): Record<string, unknown> {
  if (failure instanceof AgentApiError) {
    return {
      errorName: failure.name,
      ...failure.diagnostic,
    };
  }
  if (failure instanceof Error) {
    return {
      errorName: failure.name,
      ...(failure.stack ? { stack: failure.stack.split("\n").slice(0, 8).join("\n") } : {}),
    };
  }
  return { rawFailure: String(failure) };
}

type RecordedTurnUsage = ChatAgentTurnUsage & {
  recorded_at: string;
};

const MAX_USAGE_CACHE = 200;

const ACTIVE_ORCHESTRATION_STATUSES = new Set([
  "planned",
  "running",
  "waiting_decision",
  "reviewing",
]);

function isOrchestrationBatchActive(status?: string): boolean {
  return Boolean(status && ACTIVE_ORCHESTRATION_STATUSES.has(status));
}

function buildCompletedBatchObservation(
  homeDir: string,
  batch: PublicOrchestrationBatch,
): Record<string, unknown> {
  const totalSlots = batch.workers.reduce((sum, w) => sum + Math.max(1, w.reportedPlans.length), 0);
  // 留足 24,000 字符总窗口，保证序列化后稳居 MAX_TOOL_OUTPUT_CHARS (28,000) 内且不发生外层截断
  const perReportBudget = Math.max(4_500, Math.floor(24_000 / Math.max(1, totalSlots)));

  const workerRows = batch.workers.map((w) => {
    const workerSession = w.workerSessionId
      ? defaultWorkerSessionManager.getSession(homeDir, w.workerSessionId)
      : null;
    const latestCliRun =
      !workerSession && w.cliRunIds.length > 0
        ? defaultManagedCliRunner.getRun(homeDir, w.cliRunIds[w.cliRunIds.length - 1]!)
        : null;
    const acceptance = workerSession?.acceptance ?? latestCliRun?.acceptance;
    const codeChangesDetected = acceptance
      ? Boolean(acceptance.hasChanges)
      : w.permissionMode === "plan"
        ? false
        : undefined;

    const plans = w.reportedPlans.map((p) => {
      let fullMarkdown = "";
      try {
        if (p.absPath && fs.existsSync(p.absPath)) {
          fullMarkdown = fs.readFileSync(p.absPath, "utf8");
        }
      } catch {
        fullMarkdown = "";
      }
      const truncated = fullMarkdown.length > perReportBudget;
      const markdown = truncated ? fullMarkdown.slice(0, perReportBudget) : fullMarkdown;
      return {
        id: p.id,
        title: p.title,
        rel_path: p.relPath,
        ...(p.targetFiles?.length ? { target_files: p.targetFiles } : {}),
        ...(fullMarkdown ? { total_chars: fullMarkdown.length, truncated, markdown } : {}),
      };
    });

    const hasSubstantialPlanMarkdown = plans.some((p) => (p.markdown?.length ?? 0) >= 300);
    const fullTextFallback = (
      workerSession?.finalSummary ||
      w.workerSummary?.summary ||
      latestCliRun?.finalSummary ||
      ""
    ).trim();

    let summaryBlock: Record<string, unknown> | undefined;
    if (hasSubstantialPlanMarkdown) {
      const lead = (w.workerSummary?.summary || fullTextFallback).slice(0, 320);
      summaryBlock = {
        ...(w.workerSummary ? { ...w.workerSummary } : {}),
        summary:
          lead + (fullTextFallback.length > 320 ? "…（完整正文见 reported_plans[].markdown）" : ""),
        full_report_in_plans: true,
      };
    } else if (fullTextFallback) {
      const truncated = fullTextFallback.length > perReportBudget;
      summaryBlock = {
        ...(w.workerSummary ? { ...w.workerSummary } : {}),
        summary: truncated ? fullTextFallback.slice(0, perReportBudget) : fullTextFallback,
        total_chars: fullTextFallback.length,
        truncated,
      };
    }

    return {
      task_key: w.taskKey,
      role: w.role,
      title: w.title,
      ...(w.repositoryAlias ? { repository_alias: w.repositoryAlias } : {}),
      agent: w.agentId || w.tool,
      permission_mode: w.permissionMode,
      status: w.status,
      ...(codeChangesDetected !== undefined ? { code_changes_detected: codeChangesDetected } : {}),
      ...(acceptance
        ? {
            acceptance_totals: {
              changed_repos: acceptance.totals.changedRepos,
              changed_files: acceptance.totals.changedFiles,
              insertions: acceptance.totals.insertions,
              deletions: acceptance.totals.deletions,
              new_commits: acceptance.totals.newCommits,
            },
          }
        : {}),
      ...(w.error ? { error: w.error } : {}),
      ...(summaryBlock ? { worker_summary: summaryBlock } : {}),
      reported_plans: plans,
      ...(w.reviewHistory.length
        ? {
            review_history: w.reviewHistory.slice(-2).map((r) => ({
              attempt: r.attempt,
              verdict: r.verdict,
              feedback: r.feedback,
            })),
          }
        : {}),
    };
  });

  const allReadOnlyPlan =
    batch.workers.length > 0 && batch.workers.every((w) => w.permissionMode === "plan");
  const anyCodeChanges = workerRows.some((w) => w.code_changes_detected === true);
  const anyTruncated = workerRows.some(
    (w) =>
      w.reported_plans.some((p) => Boolean(p.truncated)) ||
      Boolean((w.worker_summary as { truncated?: boolean } | undefined)?.truncated),
  );

  const noteParts = [
    "所有子 Agent 编排任务已到达终态，以上为各子 Agent 的真实交卷摘要与完整 Plan/报告正文。请立即汇总核心设计结论并继续推进用户最初交代的后续步骤；若后续包含删除/归档/外发/改码等高危动作，必须生成确认卡片由用户确认，严禁跳过确认。",
  ];
  if (allReadOnlyPlan && !anyCodeChanges) {
    noteParts.push(
      "本批次全部子 Agent 均为只读 plan 模式且未产生代码改动，无需额外调用 get_workspace_git_status 验脏。",
    );
  }
  if (anyTruncated) {
    noteParts.push(
      "若某份报告标记 truncated=true 且你需要后半段细节，可直接调用 inspect_worker_batch(batch_id, worker_task_key, offset) 读取剩余正文切片，禁止重复派发相同子 Agent 调研。",
    );
  }

  return {
    intent: "dispatch_workers",
    batch_id: batch.batchId,
    title: batch.title,
    goal: batch.goal,
    status: batch.status,
    workspace_id: batch.workspaceId,
    ...(batch.workspaceSlug ? { workspace_slug: batch.workspaceSlug } : {}),
    all_workers_read_only_plan: allReadOnlyPlan,
    any_code_changes: anyCodeChanges,
    ...(batch.summaryMd ? { summary_md: batch.summaryMd.slice(0, 4000) } : {}),
    ...(batch.finishedAt ? { finished_at: batch.finishedAt } : {}),
    workers: workerRows,
    decisions: batch.decisions.map((d) => ({
      decision_id: d.decisionId,
      worker_role: d.workerRole,
      question: d.question,
      status: d.status,
      ...(d.answer ? { answer: d.answer } : {}),
    })),
    note: noteParts.join(" "),
  };
}

function formatRunningBatchSnapshot(homeDir: string, batches: PublicOrchestrationBatch[]): string {
  const lines: string[] = [];
  for (const batch of batches) {
    lines.push(
      `后台子 Agent 编排批次「**${batch.title}**」（\`${batch.batchId}\`）仍在执行中（状态：\`${batch.status}\`）：`,
    );
    for (const w of batch.workers) {
      const hb = readWorkerSessionHeartbeat(homeDir, w.workerSessionId, w.startedAt);
      const elapsedText =
        hb?.elapsed_seconds !== null && hb?.elapsed_seconds !== undefined
          ? `，已运行 ${hb.elapsed_seconds}s`
          : "";
      const planText = w.reportedPlans.length ? `，已产出 ${w.reportedPlans.length} 份 Plan` : "";
      const previewText = hb?.last_preview ? ` · 最新进展：${hb.last_preview}` : "";
      lines.push(
        `- **${w.role}**（${w.title} · \`${w.agentId || w.tool}\`）：\`${w.status}\`${elapsedText}${planText}${previewText}`,
      );
    }
    const pendingDecisions = batch.decisions.filter((d) => d.status === "pending");
    for (const d of pendingDecisions) {
      lines.push(
        `- **待拍板问题**（${d.workerRole}）：${d.question}${d.options?.length ? `（可选：${d.options.join(" / ")}）` : ""} — 可直接在上方编排卡片点击选项或回复答案。`,
      );
    }
  }
  lines.push(
    "",
    "所有子 Agent 完成后系统将**自动唤醒**主 Agent 汇总方案并推进后续步骤，无需反复发送「继续」。",
  );
  return lines.join("\n");
}

export function registerAgentRoutes(
  app: FastifyInstance,
  home = stateDirectory(),
  apiOrigin = process.env.CWM_API_ORIGIN || "http://127.0.0.1:8000",
  turnManager: AgentTurnManager = createAgentTurnManager(),
  updateManager?: UpdateManager,
  pipelineWatcher?: PipelineWatcherManager,
  orchestrationManager?: OrchestrationManager,
) {
  const load = () => readState(home);
  const sessionUsage = new Map<string, RecordedTurnUsage>();
  const sessionActiveSkills = new Map<string, Set<string>>();
  const executingCards = new Set<string>();
  const resumingThreads = new Set<string>();
  const wakeupTimers = new Set<ReturnType<typeof setTimeout>>();

  const buildAutoExecuteAction = (recorder: FlightRecorder) => {
    return async (proposal: ChatActionProposal) => {
      if (!isSingleActionIntent(proposal.intent)) {
        return {
          status: "failed" as const,
          error_message: `不支持自主执行的动作意图：${proposal.intent}`,
        };
      }
      return executeSingleAction(
        {
          app,
          apiOrigin,
          home,
          load,
          recorder,
          ...(updateManager ? { updateManager } : {}),
          ...(pipelineWatcher ? { pipelineWatcher } : {}),
        },
        {
          intent: proposal.intent,
          title: proposal.title,
          payload: proposal.payload || {},
          preview: proposal.preview || {},
        },
      );
    };
  };

  const syncAutonomousReceiptCards = async (
    proposals: ChatActionProposal[],
    savedCards: ActionCardDto[] | undefined,
    overrideState?: ClientState,
  ) => {
    if (!savedCards?.length) return;
    for (let idx = 0; idx < proposals.length && idx < savedCards.length; idx += 1) {
      const proposal = proposals[idx];
      const card = savedCards[idx];
      if (!proposal?.initialStatus || !card?.id) continue;
      const patched = await apiJson<ActionCardDto>(
        apiOrigin,
        `/api/chats/actions/${encodeURIComponent(card.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            status: proposal.initialStatus,
            result: proposal.initialResult || {},
            error_message: proposal.initialErrorMessage || "",
          }),
        },
        overrideState,
      ).catch(() => ({
        ok: false as const,
        status: 0,
        body: undefined as ActionCardDto | undefined,
      }));
      if (patched.ok && patched.body) {
        savedCards[idx] = patched.body;
      } else {
        savedCards[idx] = {
          ...card,
          status: proposal.initialStatus,
          result: proposal.initialResult || {},
          error_message: proposal.initialErrorMessage || "",
        };
      }
    }
  };

  const findWaitingThreadsForSession = (
    targetSessionId: string,
    batchId?: string,
  ): Array<{ threadId: string; waitingBatchIds: string[] }> => {
    const cp = new FileCheckpointer<ChatAgentGraphState>(home);
    const matched: Array<{ threadId: string; waitingBatchIds: string[] }> = [];
    for (const summary of cp.listThreads()) {
      if (summary.status !== "interrupted") continue;
      const latest = cp.latest(summary.threadId);
      if (!latest || latest.status !== "interrupted") continue;
      if (latest.state.sessionId !== targetSessionId) continue;
      const waitingBatchIds = (latest.state.pendingApprovals ?? [])
        .map((p) => p.waitingBatchId)
        .filter((id): id is string => Boolean(id));
      if (!waitingBatchIds.length) continue;
      if (batchId && !waitingBatchIds.includes(batchId)) continue;
      matched.push({ threadId: summary.threadId, waitingBatchIds });
    }
    return matched;
  };

  let routesClosed = false;
  const scheduleWakeupForCompletedBatch = (batch: PublicOrchestrationBatch, attempt = 0) => {
    if (routesClosed || !batch.parentSessionId) return;
    const parentSessionId = batch.parentSessionId;
    const runWakeup = async () => {
      if (routesClosed) return;
      const waiting = findWaitingThreadsForSession(parentSessionId, batch.batchId);
      if (waiting.length === 0) {
        if (turnManager.get(parentSessionId) && attempt < 20) {
          scheduleRetry();
        }
        return;
      }
      for (const item of waiting) {
        if (routesClosed) return;
        if (resumingThreads.has(item.threadId)) continue;
        try {
          const res = await app.inject({
            method: "POST",
            url: `/local/agent/sessions/${encodeURIComponent(parentSessionId)}/resume`,
            payload: { threadId: item.threadId },
          });
          if (res.statusCode === 409 && attempt < 20) {
            scheduleRetry();
            return;
          }
        } catch {
          // ignore wakeup error when server is shutting down
        }
      }
    };
    const scheduleRetry = () => {
      if (routesClosed) return;
      const timer = setTimeout(() => {
        wakeupTimers.delete(timer);
        scheduleWakeupForCompletedBatch(batch, attempt + 1);
      }, 200);
      wakeupTimers.add(timer);
    };
    const timer = setTimeout(
      () => {
        wakeupTimers.delete(timer);
        void runWakeup();
      },
      attempt === 0 ? 30 : 200,
    );
    wakeupTimers.add(timer);
  };

  const unsubscribeOrchestrationGlobal = orchestrationManager?.subscribeGlobal((event) => {
    if (event.type === "done" && event.batch.parentSessionId) {
      scheduleWakeupForCompletedBatch(event.batch);
    }
  });

  app.addHook("onClose", async () => {
    routesClosed = true;
    unsubscribeOrchestrationGlobal?.();
    for (const timer of wakeupTimers) clearTimeout(timer);
    wakeupTimers.clear();
  });

  const bindInterruptedApprovalCards = (
    checkpointer: {
      updateLatestState?: (
        threadId: string,
        updater: (state: ChatAgentGraphState) => ChatAgentGraphState,
      ) => unknown;
    },
    threadId: string,
    messageId: string | undefined,
    savedCards: ActionCardDto[] | undefined,
  ) => {
    if (!savedCards?.length || !checkpointer.updateLatestState) return;
    const cardIdByToolCallId = new Map<string, string>();
    for (const card of savedCards) {
      const tcId =
        card.preview && typeof card.preview.checkpoint_tool_call_id === "string"
          ? card.preview.checkpoint_tool_call_id
          : "";
      if (tcId && card.id) cardIdByToolCallId.set(tcId, card.id);
    }
    if (cardIdByToolCallId.size === 0) return;
    checkpointer.updateLatestState(threadId, (prev) => ({
      ...prev,
      ...(messageId ? { interruptedMessageId: messageId } : {}),
      pendingApprovals: prev.pendingApprovals.map((item) => {
        const bound = cardIdByToolCallId.get(item.toolCallId);
        return bound ? { ...item, cardId: bound } : item;
      }),
    }));
  };

  const visionCoordinator = new AttachmentVisionCoordinator(apiOrigin);

  const previewReviewNotification = async (releaseId: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/local/releases/${encodeURIComponent(releaseId)}/review/notification-preview`,
    });
    const parsed = JSON.parse(res.body || "{}") as {
      message?: string;
      channel?: { platform?: string; purpose?: string };
      content?: string;
      token?: string;
      already_sent?: boolean;
      stale?: boolean;
    };
    if (res.statusCode >= 400) {
      throw new Error(parsed.message || `获取审查通知预览失败（HTTP ${res.statusCode}）`);
    }
    return parsed;
  };

  const rememberUsage = (sessionId: string, usage: ChatAgentTurnUsage) => {
    if (sessionUsage.size >= MAX_USAGE_CACHE && !sessionUsage.has(sessionId)) {
      const oldest = sessionUsage.keys().next().value;
      if (oldest) sessionUsage.delete(oldest);
    }
    sessionUsage.set(sessionId, {
      ...usage,
      recorded_at: new Date().toISOString(),
    });
  };

  const rememberSkill = (sessionId: string, skillId: string) => {
    if (sessionActiveSkills.size >= MAX_USAGE_CACHE && !sessionActiveSkills.has(sessionId)) {
      const oldest = sessionActiveSkills.keys().next().value;
      if (oldest) sessionActiveSkills.delete(oldest);
    }
    const set = sessionActiveSkills.get(sessionId) ?? new Set<string>();
    set.add(skillId);
    sessionActiveSkills.set(sessionId, set);
  };

  const ensureReleaseAudit = async (releaseId: string) => {
    const latestRes = await app.inject({
      method: "GET",
      url: `/local/releases/${encodeURIComponent(releaseId)}/audit`,
    });
    if (latestRes.statusCode < 400) {
      try {
        const latest = JSON.parse(latestRes.body) as {
          runId?: string;
          stale?: boolean;
          result?: string;
          summary?: string;
          formatVersion?: number;
        };
        if (latest.runId && !latest.stale && (latest.formatVersion || 0) >= 5) {
          return {
            runId: latest.runId,
            result: latest.result || "PASS",
            summary: latest.summary || "",
            reused: true,
          };
        }
      } catch {
        // run fresh audit below
      }
    }
    const freshRes = await app.inject({
      method: "POST",
      url: `/local/releases/${encodeURIComponent(releaseId)}/audit`,
    });
    if (freshRes.statusCode >= 400) {
      let msg = `拉取版本本机快照失败（HTTP ${freshRes.statusCode}）`;
      try {
        const errBody = JSON.parse(freshRes.body) as { message?: string };
        if (errBody.message) msg = errBody.message;
      } catch {
        // keep default
      }
      throw new Error(msg);
    }
    const fresh = JSON.parse(freshRes.body) as { id: string; result: string; summary: string };
    return {
      runId: fresh.id,
      result: fresh.result || "PASS",
      summary: fresh.summary || "",
      reused: false,
    };
  };

  const buildSkillMetaTools = (options: {
    sessionId: string;
    mentions: MentionInput[];
    userMessage: string;
    settings: { baseUrl: string; model: string; apiKey: string };
    signal?: AbortSignal;
    recorder?: FlightRecorder;
    excludeSkillIds?: ReadonlySet<string>;
    emitStep: (event: "step_start" | "step_update" | "step_done", step: ChatAgentStep) => void;
    emitProposal: (proposal: ChatActionProposal) => void;
    collectedProposals: ChatActionProposal[];
  }): ChatAgentTool[] => {
    const runnableSkillIds = listRunnableIsolatedSkillIds(home).filter((id) => {
      if (options.excludeSkillIds?.has(id)) return false;
      const doc = getSkillDocument(id, home);
      return !doc?.manifest.explicitOnly;
    });
    const runnableSet = new Set(runnableSkillIds);
    const capabilityParts: string[] = [];
    if (runnableSet.has("think")) capabilityParts.push("动手前跨仓方案论证与定范围（think）");
    if (runnableSet.has("requirement-draft")) {
      capabilityParts.push("基于代码录入起草需求（requirement-draft）");
    }
    if (runnableSet.has("impact-analysis")) {
      capabilityParts.push("已有需求影响面评估（impact-analysis）");
    }
    if (runnableSet.has("code-search")) capabilityParts.push("跨仓源码链路检索（code-search）");
    if (runnableSet.has("staging-review")) capabilityParts.push("Staging 审查（staging-review）");
    if (runnableSet.has("repo-summary")) capabilityParts.push("仓库画像（repo-summary）");
    const usageHints: string[] = [];
    const querySkills = ["code-search", "think"].filter((id) => runnableSet.has(id));
    if (querySkills.length > 0) {
      usageHints.push(`调用 ${querySkills.join(" / ")} 时传入自包含 query`);
    }
    if (runnableSet.has("requirement-draft")) {
      usageHints.push(
        "调用 requirement-draft 时传入用户意图 title / requirement_content 与 repositories，该 Skill 会自动产出预填完整的创建需求/Workspace 确认卡片",
      );
    }
    const repoSkills = ["code-search", "think", "impact-analysis", "requirement-draft"].filter(
      (id) => runnableSet.has(id),
    );
    const workspaceSkills = ["think", "code-search"].filter((id) => runnableSet.has(id));
    const requirementSkills = ["think", "impact-analysis", "code-search"].filter((id) =>
      runnableSet.has(id),
    );
    const runSkillDescription = runnableSkillIds.length
      ? `调用当前已启用的隔离上下文 Skill（${runnableSkillIds.join(" / ")}）${capabilityParts.length ? `，完成${capabilityParts.join("、")}` : ""}。${usageHints.length ? `${usageHints.join("；")}。` : ""}`
      : "调用隔离上下文 Skill（当前无已启用的隔离 Skill，可在「设置 → Skills 管理」开启）。";
    return [
      {
        name: "run_skill",
        label: "执行应用内 Skill",
        category: "Skills",
        description: runSkillDescription,
        parameters: {
          type: "object",
          properties: {
            skill_id: {
              type: "string",
              enum: runnableSkillIds,
              description: "要执行的 Skill ID",
            },
            ...(runnableSet.has("requirement-draft")
              ? {
                  title: {
                    type: "string",
                    description: "可选，需求标题或主题摘要（requirement-draft 专用）",
                  },
                  requirement_content: {
                    type: "string",
                    description: "可选，用户提供的原始需求正文或详细说明（requirement-draft 专用）",
                  },
                  requirement_key: {
                    type: "string",
                    description:
                      "可选，用户明确指定的需求正式编号如 #35100（requirement-draft 专用）",
                  },
                }
              : {}),
            query: {
              type: "string",
              description: querySkills.length
                ? `自包含的问题描述（${querySkills.join(" / ")} 专用，需无模糊指代词）`
                : "可选，自包含的问题描述",
            },
            repositories: {
              type: "array",
              items: { type: "string" },
              description: repoSkills.length
                ? `可选，仅当用户本轮明确限定特定仓库时传入的仓库别名数组（${repoSkills.join(" / ")} 专用，禁止继承上一轮无关仓库）`
                : "可选，仓库别名数组（禁止继承上一轮无关仓库）",
            },
            ref: {
              type: "string",
              description: "可选，指定 Git 分支或引用（如 origin/production，code-search 专用）",
            },
            release: {
              type: "string",
              description: "目标版本号、发布日期或版本 ID（版本类 Skill）",
            },
            workspace: {
              type: "string",
              description: workspaceSkills.length
                ? `可选，目标 Workspace ID 或 slug（${workspaceSkills.join(" / ")} 支持）`
                : "可选，目标 Workspace ID 或 slug",
            },
            requirement: {
              type: "string",
              description: requirementSkills.length
                ? `可选，目标需求编号或 ID（${requirementSkills.join(" / ")} 支持自动穿透关联 Workspace）`
                : "可选，目标需求编号或 ID",
            },
            repository: { type: "string", description: "目标仓库别名或仓库 ID（仓库类 Skill）" },
          },
          required: ["skill_id"],
        },
        execute: async (args) => {
          const skillId = String(args.skill_id || "").trim();
          const skillDoc = getSkillDocument(skillId, home);
          if (skillDoc?.manifest.explicitOnly) {
            throw new Error(
              `Skill「/${skillId}」仅允许用户显式通过 /${skillId} 触发，禁止隐式调用。`,
            );
          }
          if (options.excludeSkillIds?.has(skillId)) {
            throw new Error(
              `当前已启用外部 Worker 执行引擎，请直接派发给用户选中的 Worker，不要改用 /${skillId} 替代。`,
            );
          }
          const subStepId = `sub-agent-${skillId}-${randomUUID().slice(0, 6)}`;
          const targetHint =
            (typeof args.repository === "string" && args.repository.trim()) ||
            (typeof args.workspace === "string" && args.workspace.trim()) ||
            (typeof args.release === "string" && args.release.trim()) ||
            (Array.isArray(args.repositories) && args.repositories.length
              ? args.repositories.map(String).join("、")
              : undefined);
          const aggregator = createSubAgentStepAggregator({
            stepId: subStepId,
            title: `Sub-Agent · ${skillDoc?.manifest.name || `/${skillId}`}`,
            subtitle: `/${skillId}`,
            engine: skillId,
            target: targetHint,
            subAgentId: subStepId,
            runId: options.recorder?.runId,
            emitStep: options.emitStep,
          });
          const { promise } = startSkillChatJob({
            skillId,
            sessionId: options.sessionId,
            invocation: {
              home,
              apiOrigin,
              loadState: load,
              settings: options.settings,
              resolveSettingsForRole: createRoleSettingsResolver(load),
              userMessage: options.userMessage,
              mentions: options.mentions,
              params: args,
              ensureReleaseAudit,
              ...(updateManager ? { updateManager } : {}),
              recorder: options.recorder,
              parentAgentId: "main",
            },
            signal: options.signal,
            onStepStart: aggregator.onStepStart,
            onStepUpdate: aggregator.onStepUpdate,
            onStepDone: aggregator.onStepDone,
            onProposal: (proposal) => {
              options.collectedProposals.push(proposal);
              options.emitProposal(proposal);
            },
          });
          rememberSkill(options.sessionId, skillId);
          let outcome;
          try {
            outcome = await promise;
            aggregator.finish({ status: "completed", markdown: outcome.markdown });
          } catch (skillErr) {
            aggregator.finish({
              status: "error",
              error: skillErr instanceof Error ? skillErr.message : "Sub-Agent 执行失败",
            });
            throw skillErr;
          }
          return {
            summary: `已完成 Sub-Agent /${skillId}`,
            data: {
              skill_id: skillId,
              markdown: outcome.markdown,
              proposals_count: outcome.proposals.length,
              ...(outcome.proposals.length > 0
                ? {
                    note: "Skill 已生成预填完整的确认卡片，请直接呈现最终定稿内容给用户审阅，不要再重复调用 propose_create_requirement 或 propose_task_plan。",
                  }
                : {}),
            },
          };
        },
      },
      {
        name: "load_skill",
        label: "加载 Skill 指导",
        category: "Skills",
        description: "按需读取指定应用内 Skill 的完整 SKILL.md 规则指导。",
        parameters: {
          type: "object",
          properties: {
            skill_id: { type: "string", description: "Skill ID" },
          },
          required: ["skill_id"],
        },
        execute: async (args) => {
          const skillId = String(args.skill_id || "").trim();
          const doc = getSkillDocument(skillId, home);
          if (!doc) throw new Error(`未找到 Skill：${skillId}`);
          if (isSkillBlockedByTeamMode(skillId, home)) {
            throw new Error(
              `Skill「/${skillId}」属于团队协作模式，请先前往「设置 → 团队与共享」开启团队协作模式。`,
            );
          }
          if (isSkillDisabled(skillId, home)) {
            throw new Error(
              `Skill「/${skillId}」已在设置中停用，可在「设置 → Skills 管理」重新启用。`,
            );
          }
          rememberSkill(options.sessionId, skillId);
          return {
            summary: `已加载 Skill /${skillId}（${doc.manifest.name}）`,
            data: {
              id: doc.manifest.id,
              name: doc.manifest.name,
              mode: doc.manifest.mode,
              prompt: doc.prompt,
            },
          };
        },
      },
    ];
  };

  app.get("/local/agent/context-meta", async (request) => {
    const query = (request.query ?? {}) as { sessionId?: string };
    const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
    const state = load();
    const chatRoute = resolveAiSettingsForRole(state, "chat");
    const coordinatorRoute = resolveAiSettingsForRole(state, "coordinator");
    const workerRoute = resolveAiSettingsForRole(state, "worker");
    const compactRoute = resolveAiSettingsForRole(state, "compact");
    const visionRoute = resolveAiSettingsForRole(state, "vision");
    const model = chatRoute.settings.model || "";
    const baseLimitInfo = resolveModelContextLimit(model);
    const limitInfo = chatRoute.contextLimitOverride
      ? { limit: chatRoute.contextLimitOverride, source: "known_model" as const }
      : baseLimitInfo;
    const teamEnabled = isTeamModeEnabled(state);
    const skillSummaries = listActiveSkillSummaries(home);
    const parts = buildChatAgentSystemPromptParts({
      today: todayDateString(),
      localRoot: state.root,
      mentionsContext: "",
      enabledSkillIds: skillSummaries.map((item) => item.id),
      teamEnabled,
      teamIdentity: teamEnabled
        ? {
            member: state.team?.member || "",
            displayName: state.team?.displayName || "",
            aliases: state.team?.aliases ?? [],
            effectiveApiOrigin: resolveApiOrigin(state, apiOrigin),
          }
        : undefined,
    });
    const skillIndexText = buildSkillIndexPrompt(skillSummaries);
    const activeSkills = sessionId
      ? (sessionActiveSkills.get(sessionId) ?? new Set<string>())
      : new Set<string>();
    const liveMcpTools = await buildMcpChatTools(state).catch(() => [] as ChatAgentTool[]);
    let compactionMeta: {
      summary_md: string;
      summary_upto_seq: number;
      compacted_at: string | null;
      tokens: number;
    } | null = null;
    if (sessionId) {
      try {
        const sessionRes = await apiJson<ChatSessionDto>(
          apiOrigin,
          `/api/chats/${encodeURIComponent(sessionId)}`,
        );
        if (sessionRes.ok && sessionRes.body?.summary_md?.trim()) {
          const text = formatCompactedMemoryBlock(
            sessionRes.body.summary_md,
            sessionRes.body.summary_upto_seq || 0,
          );
          compactionMeta = {
            summary_md: sessionRes.body.summary_md,
            summary_upto_seq: sessionRes.body.summary_upto_seq || 0,
            compacted_at: sessionRes.body.compacted_at || null,
            tokens: estimateTokens(text),
          };
        }
      } catch {
        // ignore transient fetch errors when building context-meta
      }
    }
    const disabledToolsSet = new Set(state.disabledTools ?? []);
    const allBuiltInAndMetaTools = [
      ...createChatAgentTools(apiOrigin, load, {
        app,
        home,
        ...(updateManager ? { updateManager } : {}),
        ...(pipelineWatcher ? { pipelineWatcher } : {}),
        ...(orchestrationManager ? { orchestrationManager } : {}),
      }),
      ...buildSkillMetaTools({
        sessionId: sessionId || "meta",
        mentions: [],
        userMessage: "",
        settings: { baseUrl: "", model: "", apiKey: "" },
        emitStep: () => undefined,
        emitProposal: () => undefined,
        collectedProposals: [],
      }),
    ];
    const tools = [
      ...allBuiltInAndMetaTools.filter((tool) => !disabledToolsSet.has(tool.name)),
      ...liveMcpTools,
    ];
    const builtinTools: Array<{
      name: string;
      label: string;
      category: string;
      kind: "tool";
      tokens: number;
      chars: number;
    }> = [];
    const mcpTools: Array<{
      name: string;
      label: string;
      server_name: string;
      kind: "mcp";
      tokens: number;
      chars: number;
    }> = [];

    for (const tool of tools) {
      const serialized = JSON.stringify({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      });
      const tokens = estimateTokens(serialized);
      if (tool.kind === "mcp") {
        mcpTools.push({
          name: tool.name,
          label: tool.label,
          server_name: tool.serverName || tool.category || "MCP",
          kind: "mcp",
          tokens,
          chars: serialized.length,
        });
      } else {
        builtinTools.push({
          name: tool.name,
          label: tool.label,
          category: tool.category,
          kind: "tool",
          tokens,
          chars: serialized.length,
        });
      }
    }

    const indexTokens = estimateTokens(skillIndexText);
    const activeInlineTokens = skillSummaries
      .filter((item) => item.mode === "inline" && activeSkills.has(item.id))
      .reduce((sum, item) => sum + item.promptTokens, 0);

    return {
      model,
      context_limit: limitInfo.limit,
      context_limit_source: limitInfo.source,
      history_window_messages: CHAT_HISTORY_WINDOW,
      system_prompt: {
        tokens: estimateTokens(parts.systemBase),
        chars: parts.systemBase.length,
        preview: parts.systemBase,
      },
      rules: {
        tokens: estimateTokens(parts.rules),
        chars: parts.rules.length,
        count: parts.ruleCount,
        preview: parts.rules,
      },
      skills: {
        tokens: indexTokens + activeInlineTokens,
        index_tokens: indexTokens,
        active_tokens: activeInlineTokens,
        count: skillSummaries.length,
        items: skillSummaries.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description,
          mode: item.mode,
          long_running: item.longRunning,
          target_entity: item.targetEntity,
          source: item.source,
          tokens: item.promptTokens,
          active: activeSkills.has(item.id),
        })),
      },
      tools: {
        tokens: builtinTools.reduce((sum, item) => sum + item.tokens, 0),
        count: builtinTools.length,
        items: builtinTools,
      },
      mcp_tools: {
        tokens: mcpTools.reduce((sum, item) => sum + item.tokens, 0),
        count: mcpTools.length,
        items: mcpTools,
      },
      compaction: compactionMeta,
      routed_models: {
        chat: {
          profile_id: chatRoute.profileId,
          profile_name: chatRoute.profileName,
          model: chatRoute.settings.model,
        },
        coordinator: {
          profile_id: coordinatorRoute.profileId,
          profile_name: coordinatorRoute.profileName,
          model: coordinatorRoute.settings.model,
        },
        worker: {
          profile_id: workerRoute.profileId,
          profile_name: workerRoute.profileName,
          model: workerRoute.settings.model,
        },
        compact: {
          profile_id: compactRoute.profileId,
          profile_name: compactRoute.profileName,
          model: compactRoute.settings.model,
        },
        vision: {
          profile_id: visionRoute.profileId,
          profile_name: visionRoute.profileName,
          model: visionRoute.settings.model,
          explicit: visionRoute.isExplicit,
        },
      },
      vision_hint:
        isLikelyTextOnlyModel(chatRoute.settings.model) && !visionRoute.isExplicit
          ? { likely_text_only: true, model: chatRoute.settings.model }
          : null,
      last_turn_usage: sessionId ? (sessionUsage.get(sessionId) ?? null) : null,
    };
  });

  const SKILL_INTERNAL_REVIEW_TOOLS: Array<{
    name: string;
    label: string;
    category: string;
    description: string;
    parameters: Record<string, unknown>;
  }> = [
    {
      name: "compare_staging",
      label: "比对分支是否进入 Staging",
      category: "隔离代码工具",
      description:
        "按 commit SHA 与 patch-id 比对版本内各仓库个人分支是否已合入 staging，并识别额外提交。",
      parameters: {
        type: "object",
        properties: { repository: { type: "string", description: "仓库 ID 或别名" } },
        required: ["repository"],
      },
    },
    {
      name: "list_script_candidates",
      label: "扫描 SQL/实体脚本变更候选",
      category: "隔离代码工具",
      description: "枚举两分支间涉及 SQL、Mapper、Entity 等数据脚本改动候选文件列表。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
        },
        required: ["repository", "base", "head"],
      },
    },
    {
      name: "show_file_diff",
      label: "读取单文件差异补丁",
      category: "隔离代码工具",
      description: "查看指定仓库文件在两分支/提交间的受控截断 diff 补丁。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
          path: { type: "string" },
        },
        required: ["repository", "base", "head", "path"],
      },
    },
    {
      name: "commit_details",
      label: "查看提交详情与改动文件",
      category: "隔离代码工具",
      description: "读取指定提交 SHA 的完整提交说明、作者与改动文件清单。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string" },
          sha: { type: "string" },
        },
        required: ["repository", "sha"],
      },
    },
    {
      name: "diff_range",
      label: "读取分支区间变更摘要",
      category: "隔离代码工具",
      description: "读取两分支或提交区间的改动文件统计与提交范围。",
      parameters: {
        type: "object",
        properties: {
          repository: { type: "string" },
          base: { type: "string" },
          head: { type: "string" },
        },
        required: ["repository", "base", "head"],
      },
    },
  ];

  const buildChatToolsCatalog = () => [
    ...createChatAgentTools(apiOrigin, load, {
      app,
      home,
      ...(updateManager ? { updateManager } : {}),
      ...(pipelineWatcher ? { pipelineWatcher } : {}),
      ...(orchestrationManager ? { orchestrationManager } : {}),
    }),
    ...buildSkillMetaTools({
      sessionId: "catalog",
      mentions: [],
      userMessage: "",
      settings: { baseUrl: "", model: "", apiKey: "" },
      emitStep: () => undefined,
      emitProposal: () => undefined,
      collectedProposals: [],
    }),
  ];

  app.get("/local/agent/tools", async () => {
    const state = load();
    const disabledSet = new Set(state.disabledTools ?? []);
    const chatTools = buildChatToolsCatalog();
    const chatNameSet = new Set(chatTools.map((tool) => tool.name));
    const chatItems = chatTools.map((tool) => {
      const serialized = JSON.stringify({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      });
      const access: "read" | "write_confirm" | "meta" =
        tool.name === "run_skill" ||
        tool.name === "load_skill" ||
        tool.name === "execute_system_quick_action"
          ? "meta"
          : tool.name.startsWith("propose_")
            ? "write_confirm"
            : "read";
      return {
        name: tool.name,
        label: tool.label,
        category: tool.category,
        scope: "chat" as const,
        access,
        description: tool.description,
        parameters: tool.parameters,
        tokens: estimateTokens(serialized),
        enabled: !disabledSet.has(tool.name),
        canDisable: true,
      };
    });

    const declarativeCodeItems = DECLARATIVE_TOOL_CATALOG.filter(
      (item) => item.category === "code" && !chatNameSet.has(item.id),
    ).map((item) => ({
      name: item.id,
      label: item.label,
      category: "隔离代码工具",
      scope: "skill" as const,
      access: "read" as const,
      description: item.description,
      parameters: { type: "object", properties: {} },
      tokens: 0,
      enabled: true,
      canDisable: false,
    }));

    const reviewItems = SKILL_INTERNAL_REVIEW_TOOLS.filter(
      (item) => !chatNameSet.has(item.name),
    ).map((item) => ({
      ...item,
      scope: "skill" as const,
      access: "read" as const,
      tokens: 0,
      enabled: true,
      canDisable: false,
    }));

    const items = [...chatItems, ...declarativeCodeItems, ...reviewItems];
    const enabledCount = items.filter((item) => item.enabled).length;
    const disabledCount = items.length - enabledCount;
    const totalTokens = chatItems
      .filter((item) => item.enabled)
      .reduce((sum, item) => sum + item.tokens, 0);

    return {
      items,
      disabledTools: [...disabledSet].sort(),
      summary: {
        total: items.length,
        chatTools: chatItems.length,
        skillTools: declarativeCodeItems.length + reviewItems.length,
        enabledCount,
        disabledCount,
        totalTokens,
      },
    };
  });

  app.put("/local/agent/tools/:name/enabled", async (request, reply) => {
    const name = (request.params as { name: string }).name.trim();
    const body = (request.body ?? {}) as { enabled?: boolean };
    const validChatNames = new Set(buildChatToolsCatalog().map((tool) => tool.name));
    if (!validChatNames.has(name)) {
      return reply
        .code(404)
        .send({ code: "TOOL_NOT_FOUND", message: `未找到可配置的主对话工具：${name}` });
    }
    const enabled = body.enabled !== false;
    const state = load();
    const disabled = new Set(state.disabledTools ?? []);
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    const disabledTools = [...disabled].sort();
    writeState({ ...state, disabledTools }, home);
    return { name, enabled, disabledTools };
  });

  app.post("/local/agent/tools/reset", async () => {
    const state = load();
    writeState({ ...state, disabledTools: [] }, home);
    return { disabledTools: [] };
  });

  app.post("/local/agent/sessions/:id/compact", async (request, reply) => {
    const sessionId = (request.params as { id: string }).id;
    const state = load();
    const compactRoute = resolveAiSettingsForRole(state, "compact");
    if (
      !compactRoute.settings.baseUrl ||
      !compactRoute.settings.model ||
      !compactRoute.settings.apiKey
    ) {
      return reply.code(400).send({
        code: "AI_NOT_CONFIGURED",
        message: "请先在设置页配置 AI 模型地址、模型名称与密钥",
      });
    }
    const sessionRes = await apiJson<ChatSessionDto & { message?: string }>(
      apiOrigin,
      `/api/chats/${encodeURIComponent(sessionId)}`,
    );
    if (!sessionRes.ok) {
      return reply.code(sessionRes.status).send(sessionRes.body);
    }
    const session = sessionRes.body;
    const compactable: CompactableMessage[] = (session.messages ?? []).map((item, idx) => {
      const cardSummary = formatActionCardsForHistory(item.action_cards);
      const imageSummary = formatAttachmentVisionText(item.attachments ?? [], {
        maxCharsPerImage: 600,
        label: "历史图片",
      });
      const merged = [
        item.content_md,
        imageSummary,
        cardSummary ? `[历史操作卡片状态]\n${cardSummary}` : "",
      ]
        .filter((part) => Boolean(part && part.trim()))
        .join("\n\n");
      return {
        id: item.id,
        seq: typeof item.seq === "number" && item.seq > 0 ? item.seq : idx + 1,
        role: item.role,
        content: merged,
      };
    });
    const chatRoute = resolveAiSettingsForRole(state, "chat");
    const contextLimit =
      chatRoute.contextLimitOverride || resolveModelContextLimit(chatRoute.settings.model).limit;
    const decision = evaluateCompactionNeed({
      messages: compactable,
      existingSummaryUptoSeq: session.summary_upto_seq || 0,
      contextLimit,
      force: true,
    });
    if (!decision.shouldCompact) {
      return {
        compacted: false,
        reason: "当前未压缩的早期消息不足 3 条，暂无需压缩上下文。",
        summary_md: session.summary_md || "",
        summary_upto_seq: session.summary_upto_seq || 0,
        compacted_at: session.compacted_at || null,
        folded_count: 0,
        saved_tokens: 0,
      };
    }
    const result = await compactConversationHistory({
      settings: compactRoute.settings,
      previousSummary: session.summary_md || "",
      messagesToFold: decision.messagesToFold,
    });
    const saved = await apiJson<ChatSessionDto>(
      apiOrigin,
      `/api/chats/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          summary_md: result.summaryMd,
          summary_upto_seq: result.uptoSeq,
        }),
      },
    );
    const extracted = extractDurableMemoriesFromCompaction(home, result.summaryMd, sessionId);
    return {
      compacted: true,
      summary_md: result.summaryMd,
      summary_upto_seq: result.uptoSeq,
      compacted_at: saved.body?.compacted_at || new Date().toISOString(),
      folded_count: result.foldedCount,
      saved_tokens: result.savedTokens,
      model: compactRoute.settings.model,
      used_fallback: result.usedFallback,
      extracted_memories_count: extracted.length,
    };
  });

  app.post("/local/agent/topics/:entityType/:entityId/digest", async (request, reply) => {
    const params = request.params as { entityType: string; entityId: string };
    const entityType = params.entityType as TopicEntityType;
    if (!["workspace", "requirement", "release", "repository"].includes(entityType)) {
      return reply.code(400).send({
        code: "INVALID_TOPIC_TYPE",
        message: "不支持的主题实体类型",
      });
    }
    const entityId = String(params.entityId || "").trim();
    const state = load();
    const detailRes = await apiJson<{
      entity_type: TopicEntityType;
      entity_id: string;
      entity_label: string;
      session_count: number;
      source_fingerprint: string;
      source_sessions: TopicSourceSession[];
    }>(
      apiOrigin,
      `/api/chats/topics/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`,
    );
    if (!detailRes.ok) {
      return reply.code(detailRes.status).send(detailRes.body);
    }
    const detail = detailRes.body;
    if (!detail.source_sessions?.length) {
      return detail;
    }
    const compactRoute = resolveAiSettingsForRole(state, "compact");
    const hasAi = Boolean(
      compactRoute.settings.baseUrl &&
        compactRoute.settings.model &&
        compactRoute.settings.apiKey,
    );
    const generated = await generateTopicDigest({
      settings: hasAi ? compactRoute.settings : null,
      entityType,
      entityLabel: detail.entity_label || entityId,
      sessions: detail.source_sessions,
    });
    const saved = await apiJson(
      apiOrigin,
      `/api/chats/topics/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}/digest`,
      {
        method: "PUT",
        body: JSON.stringify({
          entity_label: detail.entity_label || entityId,
          digest_md: generated.digestMd,
          source_session_count: generated.sourceSessionCount,
          source_fingerprint: detail.source_fingerprint,
          generated_by: generated.usedFallback ? "fallback" : "llm",
        }),
      },
    );
    if (!saved.ok) {
      return reply.code(saved.status).send(saved.body);
    }
    return saved.body;
  });

  app.get("/local/agent/memories", async (request) => {
    const query = (request.query ?? {}) as { q?: string; kind?: string; limit?: string };
    const q = typeof query.q === "string" ? query.q.trim() : "";
    const kind =
      typeof query.kind === "string" &&
      ["preference", "project_fact", "decision", "lesson"].includes(query.kind)
        ? (query.kind as LongTermMemoryKind)
        : undefined;
    if (q || kind) {
      const limit = Math.max(1, Math.min(50, Number(query.limit) || 20));
      const recalled = recallLongTermMemories(home, {
        query: q,
        ...(kind ? { kind } : {}),
        limit,
      });
      return { items: recalled.recalled, total: recalled.totalStored };
    }
    const items = loadLongTermMemories(home);
    return { items, total: items.length };
  });

  app.post("/local/agent/memories", async (request, reply) => {
    const body = (request.body ?? {}) as {
      id?: string;
      kind?: string;
      title?: string;
      content?: string;
      tags?: string[];
      pinned?: boolean;
      sourceSessionId?: string;
    };
    try {
      const saved = saveLongTermMemory(home, {
        ...(body.id ? { id: body.id } : {}),
        kind: (["preference", "project_fact", "decision", "lesson"].includes(String(body.kind))
          ? body.kind
          : "project_fact") as LongTermMemoryKind,
        title: String(body.title || ""),
        content: String(body.content || ""),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        pinned: Boolean(body.pinned),
        ...(body.sourceSessionId ? { sourceSessionId: body.sourceSessionId } : {}),
      });
      return reply.code(saved.deduplicated ? 200 : 201).send(saved);
    } catch (failure) {
      return reply.code(400).send({
        code: "INVALID_MEMORY",
        message: failure instanceof Error ? failure.message : "长期记忆参数无效",
      });
    }
  });

  app.delete("/local/agent/memories/:id", async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const deleted = deleteLongTermMemory(home, id);
    if (!deleted) {
      return reply.code(404).send({ code: "MEMORY_NOT_FOUND", message: "未找到该长期记忆" });
    }
    return { ok: true, id };
  });

  app.get("/local/agent/sessions/:id/stream", async (request, reply) => {
    const sessionId = (request.params as { id: string }).id;
    const turn = turnManager.get(sessionId);
    if (!turn) {
      return reply.code(404).send({
        code: "TURN_NOT_ACTIVE",
        message: "当前会话没有正在运行的对话回合",
      });
    }
    reply.hijack();
    turn.attach(reply.raw, { includeSnapshot: true });
  });

  app.post("/local/agent/sessions/:id/cancel", async (request) => {
    const sessionId = (request.params as { id: string }).id;
    const cancelled = turnManager.cancel(sessionId);
    return { cancelled, sessionId };
  });

  app.post("/local/agent/sessions/:id/turns", async (request, reply) => {
    const sessionId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as {
      content?: string;
      mentions?: MentionInput[];
      attachment_ids?: string[];
      skill?: { id?: string } | null;
      auto_title?: boolean;
      worker_routing?: {
        agents?: string[];
        permission_mode?: string;
        auto_dispatch?: boolean;
      } | null;
      page_context?: PageContextInput | null;
    };
    const content = String(body.content || "").trim();
    const mentions = sanitizeMentions(Array.isArray(body.mentions) ? body.mentions : []);
    const attachmentIds = sanitizeAttachmentIds(body.attachment_ids);
    const workerRouting = sanitizeWorkerRouting(body.worker_routing);
    const pageContext =
      body.page_context && typeof body.page_context === "object" ? body.page_context : null;
    const isManualCompactCommand = /^\/compact(?:\s|$)/i.test(content);
    const isTaskResumeCommand =
      !isManualCompactCommand &&
      attachmentIds.length === 0 &&
      mentions.length === 0 &&
      /^(?:\/resume|resume|继续|继续执行|恢复执行|继续任务)[！!。.\s]*$/i.test(content);
    const requestedSkillId = (() => {
      if (isManualCompactCommand || isTaskResumeCommand) return "";
      const explicit = typeof body.skill?.id === "string" ? body.skill.id.trim() : "";
      if (explicit) return explicit;
      const slash = content.match(/^\/([a-z0-9-]+)(?:\s|$)/);
      if (slash && getSkillDocument(slash[1], home)) return slash[1];
      return "";
    })();
    if (!content && !requestedSkillId && attachmentIds.length === 0) {
      return reply.code(400).send({ code: "EMPTY_MESSAGE", message: "请输入对话内容或附加图片" });
    }
    const effectiveContent = content || (requestedSkillId ? `/${requestedSkillId}` : "");

    const state = load();
    const resolveRole = createRoleSettingsResolver(load);
    const chatRoute = resolveRole("chat");
    const coordinatorRoute = resolveRole("coordinator");
    const compactRoute = resolveRole("compact");
    const visionRoute = resolveRole("vision");
    const isDeterministicLocalSkill = DETERMINISTIC_LOCAL_SKILLS.has(requestedSkillId);
    if (
      !isDeterministicLocalSkill &&
      !isTaskResumeCommand &&
      (!chatRoute.settings.baseUrl || !chatRoute.settings.model || !chatRoute.settings.apiKey)
    ) {
      return reply.code(400).send({
        code: "AI_NOT_CONFIGURED",
        message: "请先在设置页配置 AI 模型地址、模型名称与密钥",
      });
    }

    const reservation = turnManager.reserve(sessionId);
    if (!reservation) {
      return reply.code(409).send({
        code: "TURN_ALREADY_RUNNING",
        message: "当前对话正在生成中，请等待完成或先点击停止",
      });
    }

    let session: ChatSessionDto;
    let userMsgId = "";
    let userAttachments: ChatAttachmentMeta[] = [];
    let recorder: FlightRecorder;
    let turn: ReturnType<AgentTurnManager["start"]>;
    const explicitSkillDoc = requestedSkillId ? getSkillDocument(requestedSkillId, home) : null;
    const isExplicitIsolated = Boolean(
      explicitSkillDoc && isSkillRunnableIsolated(explicitSkillDoc),
    );
    const activeTurnModel = isManualCompactCommand
      ? compactRoute.settings.model
      : isTaskResumeCommand
        ? "deterministic-task-resume"
        : isDeterministicLocalSkill
          ? "deterministic-local-skill"
          : isExplicitIsolated
            ? resolveRole(explicitSkillDoc?.manifest.modelRole || "coordinator").settings.model
            : chatRoute.settings.model;

    try {
      const sessionRes = await apiJson<ChatSessionDto & { message?: string }>(
        apiOrigin,
        `/api/chats/${encodeURIComponent(sessionId)}`,
      );
      if (!sessionRes.ok) {
        return reply.code(sessionRes.status).send(sessionRes.body);
      }
      session = sessionRes.body;

      const userMsgRes = await apiJson<ChatMessageDto & { message?: string }>(
        apiOrigin,
        `/api/chats/${encodeURIComponent(sessionId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            role: "user",
            content_md: effectiveContent,
            mentions,
            ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
          }),
        },
      );
      if (!userMsgRes.ok) {
        return reply.code(userMsgRes.status).send(userMsgRes.body);
      }
      userMsgId = userMsgRes.body?.id ? String(userMsgRes.body.id) : "";
      userAttachments = Array.isArray(userMsgRes.body?.attachments)
        ? userMsgRes.body.attachments
        : [];

      recorder = createFlightRecorder({
        home,
        sessionId,
        kind: isExplicitIsolated ? "skill" : "chat",
        ...(explicitSkillDoc ? { skillId: explicitSkillDoc.manifest.id } : {}),
        userPrompt:
          effectiveContent || (userAttachments.length ? `[图片 ×${userAttachments.length}]` : ""),
        model: activeTurnModel,
        source: {
          file: "frontend/client/agent-routes.ts",
          fn: "POST /local/agent/sessions/:id/turns",
        },
      });

      turn = turnManager.start(
        {
          sessionId,
          runId: recorder.runId,
          kind: isExplicitIsolated ? "skill" : "chat",
          ...(explicitSkillDoc ? { skillId: explicitSkillDoc.manifest.id } : {}),
          startedAt: new Date().toISOString(),
          isResume: false,
          ...(userMsgId ? { userMessageId: userMsgId } : {}),
          userContent: effectiveContent,
          userMentions: mentions,
          userAttachments,
        },
        reservation,
      );
      if (!turn) {
        recorder.finish("failed", "当前对话正在生成中");
        return reply.code(409).send({
          code: "TURN_ALREADY_RUNNING",
          message: "当前对话正在生成中，请等待完成或先点击停止",
        });
      }
    } finally {
      reservation.release();
    }

    const activeTurn = turn;
    const controller = activeTurn.controller;
    reply.hijack();
    activeTurn.attach(reply.raw, { includeSnapshot: false });
    const postFinishWakeupBatches: PublicOrchestrationBatch[] = [];

    const runDetachedTurn = async () => {
      let updatedTitle = "";
      const isFirstTurn = (session.messages ?? []).length === 0;
      const allowAutoTitle =
        isFirstTurn && (session.title === "新对话" || body.auto_title === true);
      if (allowAutoTitle) {
        const candidateTitle = summarizeSessionTitle({
          content: effectiveContent,
          mentions,
          skillId: requestedSkillId,
          attachments: userAttachments,
        });
        if (candidateTitle && candidateTitle !== session.title) {
          const titleRes = await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}`, {
            method: "PATCH",
            body: JSON.stringify({ title: candidateTitle }),
          }).catch(() => ({ ok: false as const }));
          if (titleRes.ok) {
            updatedTitle = candidateTitle;
            activeTurn.emit("title_updated", { title: updatedTitle });
          }
        }
      }

      const streamedSteps: ChatAgentStep[] = [];
      const upsertStreamedStep = (step: ChatAgentStep) => {
        const idx = streamedSteps.findIndex((item) => item.id === step.id);
        if (idx >= 0) streamedSteps[idx] = step;
        else streamedSteps.push(step);
      };

      const emit = (event: ChatStreamEvent) => {
        if (
          event.type === "step_start" ||
          event.type === "step_update" ||
          event.type === "step_done"
        ) {
          upsertStreamedStep(event.step);
        }
        activeTurn.emit(event.type, event as unknown as Record<string, unknown>);
      };

      const persistErrorMessage = async (errMsg: string, stepsToSave: ChatAgentStep[] = []) => {
        const finalizedSteps = sanitizeSteps(
          stepsToSave.map((step) =>
            step.status === "running"
              ? { ...step, status: "error", summary: step.summary || errMsg }
              : step,
          ),
        );
        try {
          return await apiJson<ChatMessageDto>(
            apiOrigin,
            `/api/chats/${encodeURIComponent(sessionId)}/messages`,
            {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: "",
                ...(finalizedSteps.length ? { steps: finalizedSteps } : {}),
                status: "error",
                error_message: errMsg,
              }),
            },
          );
        } catch {
          return { ok: false as const, status: 0, body: undefined as ChatMessageDto | undefined };
        }
      };

      activeTurn.emit("xray_run", {
        runId: recorder.runId,
        ...(userMsgId ? { userMessageId: userMsgId } : {}),
      });

      if (controller.signal.aborted) {
        const message = "已停止本次生成";
        const savedErr = await persistErrorMessage(message, streamedSteps);
        if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
        recorder.finish("cancelled", message);
        activeTurn.emit("error", { message });
        return;
      }

      if (isManualCompactCommand) {
        const compactStep: ChatAgentStep = {
          id: "step-compact-manual",
          kind: "tool",
          title: "压缩早期会话上下文",
          subtitle: `Compaction · ${compactRoute.settings.model}`,
          tool_name: "compact_session",
          duration_ms: 0,
          status: "running",
          summary: "正在归并早期历史记忆…",
          detail: "",
        };
        const started = Date.now();
        emit({ type: "step_start", step: compactStep });
        try {
          const compactable: CompactableMessage[] = (session.messages ?? []).map((item, idx) => {
            const cardSummary = formatActionCardsForHistory(item.action_cards);
            const imageSummary = formatAttachmentVisionText(item.attachments ?? [], {
              maxCharsPerImage: 600,
              label: "历史图片",
            });
            const merged = [
              item.content_md,
              imageSummary,
              cardSummary ? `[历史操作卡片状态]\n${cardSummary}` : "",
            ]
              .filter((part) => Boolean(part && part.trim()))
              .join("\n\n");
            return {
              id: item.id,
              seq: typeof item.seq === "number" && item.seq > 0 ? item.seq : idx + 1,
              role: item.role,
              content: merged,
            };
          });
          const chatContextLimit =
            chatRoute.contextLimitOverride ||
            resolveModelContextLimit(chatRoute.settings.model).limit;
          const decision = evaluateCompactionNeed({
            messages: compactable,
            existingSummaryUptoSeq: session.summary_upto_seq || 0,
            contextLimit: chatContextLimit,
            force: true,
          });
          let replyMd = "";
          let stepDone: ChatAgentStep;
          if (!decision.shouldCompact) {
            replyMd =
              "当前未压缩的早期消息不足 3 条，暂无需执行上下文压缩。继续对话或消息较多后再运行 `/compact`。";
            stepDone = {
              ...compactStep,
              duration_ms: Math.max(1, Date.now() - started),
              status: "completed",
              summary: "消息数量较少，无需压缩",
              detail: replyMd,
            };
          } else {
            const compacted = await compactConversationHistory({
              settings: compactRoute.settings,
              previousSummary: session.summary_md || "",
              messagesToFold: decision.messagesToFold,
              signal: controller.signal,
              recorder,
            });
            await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}`, {
              method: "PATCH",
              body: JSON.stringify({
                summary_md: compacted.summaryMd,
                summary_upto_seq: compacted.uptoSeq,
              }),
            });
            const extractedMemories = extractDurableMemoriesFromCompaction(
              home,
              compacted.summaryMd,
              sessionId,
            );
            recorder.emit({
              agentId: "main",
              kind: "memory_event",
              durationMs: Math.max(1, Date.now() - started),
              title: `手动会话压缩（折叠 ${compacted.foldedCount} 条，节省约 ${compacted.savedTokens} Tokens${extractedMemories.length ? `，沉淀 ${extractedMemories.length} 条长期记忆` : ""}）`,
              source: {
                file: "frontend/client/runtime/ai/compaction.ts",
                fn: "compactConversationHistory",
              },
              data: {
                phase: "compaction",
                mode: "manual",
                model: compactRoute.settings.model,
                profileId: compactRoute.profileId,
                foldedCount: compacted.foldedCount,
                uptoSeq: compacted.uptoSeq,
                savedTokens: compacted.savedTokens,
                usedFallback: compacted.usedFallback,
                extractedMemories: extractedMemories.map((m) => ({
                  id: m.id,
                  kind: m.kind,
                  title: m.title,
                })),
              },
            });
            recorder.emit({
              agentId: "main",
              kind: "guardrail_event",
              title: `手动触发会话压缩（折叠 ${compacted.foldedCount} 条，节省约 ${compacted.savedTokens} Tokens）`,
              source: {
                file: "frontend/client/agent-routes.ts",
                fn: "POST /local/agent/sessions/:id/turns",
              },
              data: {
                rule: "P-18_manual_compaction",
                model: compactRoute.settings.model,
                profileId: compactRoute.profileId,
                foldedCount: compacted.foldedCount,
                uptoSeq: compacted.uptoSeq,
                savedTokens: compacted.savedTokens,
                usedFallback: compacted.usedFallback,
              },
            });
            replyMd = [
              `已完成会话上下文压缩（模型：\`${compactRoute.settings.model}\`${compacted.usedFallback ? " · 降级摘录" : ""}）：`,
              `- 折叠范围：共压缩 **${compacted.foldedCount}** 条历史消息（覆盖至第 #${compacted.uptoSeq} 条）`,
              `- 预计节省：约 **${compacted.savedTokens}** Tokens`,
              "",
              "### 当前压缩记忆",
              "",
              compacted.summaryMd,
            ].join("\n");
            stepDone = {
              ...compactStep,
              duration_ms: Math.max(1, Date.now() - started),
              status: "completed",
              summary: `已折叠 ${compacted.foldedCount} 条早期消息，节省约 ${compacted.savedTokens} Tokens`,
              detail: compacted.summaryMd.slice(0, 3000),
            };
            activeTurn.emit("compaction", {
              summary_md: compacted.summaryMd,
              summary_upto_seq: compacted.uptoSeq,
              folded_count: compacted.foldedCount,
              saved_tokens: compacted.savedTokens,
            });
          }
          emit({ type: "step_done", step: stepDone });
          emit({ type: "text_delta", delta: replyMd });
          const savedAssistant = await apiJson<ChatMessageDto & { action_cards?: ActionCardDto[] }>(
            apiOrigin,
            `/api/chats/${encodeURIComponent(sessionId)}/messages`,
            {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: replyMd,
                steps: sanitizeSteps([stepDone]),
                status: "completed",
                action_cards: [],
              }),
            },
          );
          if (!savedAssistant.ok) {
            const endpoint = `/api/chats/${encodeURIComponent(sessionId)}/messages`;
            throw new AgentApiError(
              extractApiError(
                savedAssistant.body,
                `保存压缩结果失败（HTTP ${savedAssistant.status}）`,
              ),
              {
                stage: "persist_compaction_message",
                method: "POST",
                endpoint,
                httpStatus: savedAssistant.status,
                responseBody: savedAssistant.body,
              },
            );
          }
          if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
          recorder.finish("succeeded");
          activeTurn.emit("persisted", {
            message: savedAssistant.body,
            title: updatedTitle || session.title,
          });
          activeTurn.emit("done", {
            content: replyMd,
            steps: [stepDone],
            proposals: [],
            usage: { rounds: 1 },
          });
        } catch (failure) {
          const message = controller.signal.aborted
            ? "已停止本次生成"
            : failure instanceof Error
              ? failure.message
              : "会话压缩失败";
          const savedErr = await persistErrorMessage(message, streamedSteps);
          if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
          recorder.finish(
            controller.signal.aborted ? "cancelled" : "failed",
            message,
            controller.signal.aborted ? undefined : buildFailureDiagnostic(failure),
          );
          activeTurn.emit("error", { message });
        }
        return;
      }

      if (isTaskResumeCommand) {
        if (orchestrationManager) {
          const sessionBatches = orchestrationManager.listBatches({ parentSessionId: sessionId });
          const activeSessionBatches = sessionBatches.filter((b) =>
            isOrchestrationBatchActive(b.status),
          );
          if (activeSessionBatches.length > 0) {
            const snapshotMd = formatRunningBatchSnapshot(home, activeSessionBatches);
            const waitStep: ChatAgentStep = {
              id: "step-batch-status-snapshot",
              kind: "tool",
              title: "读取后台子 Agent 编排实时进度",
              subtitle: "Orchestration",
              tool_name: "inspect_worker_batch",
              duration_ms: 1,
              status: "completed",
              summary: `${activeSessionBatches.length} 个子 Agent 批次仍在运行中，完工后自动唤醒`,
              detail: snapshotMd.slice(0, 3000),
            };
            emit({ type: "step_start", step: { ...waitStep, status: "running" } });
            emit({ type: "step_done", step: waitStep });
            emit({ type: "text_delta", delta: snapshotMd });
            const savedAssistant = await apiJson<
              ChatMessageDto & { action_cards?: ActionCardDto[] }
            >(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: snapshotMd,
                steps: sanitizeSteps([waitStep]),
                status: "completed",
                action_cards: [],
              }),
            });
            if (savedAssistant.ok) {
              if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
              activeTurn.emit("persisted", {
                message: savedAssistant.body,
                title: updatedTitle || session.title,
              });
            }
            recorder.finish("succeeded");
            activeTurn.emit("done", {
              content: snapshotMd,
              steps: [waitStep],
              proposals: [],
              usage: { rounds: 0 },
            });
            return;
          }

          const waitingThreads = findWaitingThreadsForSession(sessionId);
          for (const wt of waitingThreads) {
            for (const bId of wt.waitingBatchIds) {
              const b = orchestrationManager.getBatch(bId);
              if (b && !isOrchestrationBatchActive(b.status)) {
                postFinishWakeupBatches.push(b);
              }
            }
          }
          if (postFinishWakeupBatches.length > 0) {
            const wakeMd =
              "检测到后台子 Agent 编排批次已完工，正在唤醒主 Agent 汇总产出并继续后续步骤…";
            emit({ type: "text_delta", delta: wakeMd });
            const savedAssistant = await apiJson<
              ChatMessageDto & { action_cards?: ActionCardDto[] }
            >(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: wakeMd,
                steps: [],
                status: "completed",
                action_cards: [],
              }),
            });
            if (savedAssistant.ok) {
              if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
              activeTurn.emit("persisted", {
                message: savedAssistant.body,
                title: updatedTitle || session.title,
              });
            }
            recorder.finish("succeeded");
            activeTurn.emit("done", {
              content: wakeMd,
              steps: [],
              proposals: [],
              usage: { rounds: 0 },
            });
            return;
          }
        }

        const resumableCard = (() => {
          const msgs = Array.isArray(session.messages) ? session.messages : [];
          for (let mIdx = msgs.length - 1; mIdx >= 0; mIdx -= 1) {
            const cardsInMsg = Array.isArray(msgs[mIdx]?.action_cards)
              ? (msgs[mIdx].action_cards as ActionCardDto[])
              : [];
            for (let cIdx = cardsInMsg.length - 1; cIdx >= 0; cIdx -= 1) {
              const candidate = cardsInMsg[cIdx];
              if (
                candidate &&
                (candidate.status === "partial_failed" ||
                  candidate.status === "failed" ||
                  candidate.status === "pending")
              ) {
                return candidate;
              }
            }
          }
          return null;
        })();

        if (resumableCard) {
          const resumeStep: ChatAgentStep = {
            id: "step-task-resume",
            kind: "tool",
            title: `从断点继续执行：${resumableCard.title}`,
            subtitle: "Task Resume",
            tool_name: "resume_action_card",
            duration_ms: 0,
            status: "running",
            summary: "",
            detail: "",
          };
          const started = Date.now();
          emit({ type: "step_start", step: resumeStep });
          try {
            let executePayload: Record<string, unknown> = {};
            let blockedReason = "";

            if (
              resumableCard.intent === "task_plan" &&
              Array.isArray(resumableCard.payload?.tasks)
            ) {
              const planTasks = resumableCard.payload.tasks as Array<{
                id: string;
                intent: string;
                title: string;
                status: string;
                payload?: Record<string, unknown>;
                preview?: Record<string, unknown>;
              }>;
              const pausedTask = planTasks.find((t) => t.status === "waiting_confirm");
              const failedTask = planTasks.find(
                (t) => t.status === "partial_failed" || t.status === "failed",
              );
              if (pausedTask) {
                const needsExplicitCheckbox =
                  (pausedTask.intent === "delete_workspace" &&
                    Boolean(pausedTask.preview?.requires_confirmation) &&
                    Array.isArray(pausedTask.preview?.warnings) &&
                    (pausedTask.preview.warnings as unknown[]).length > 0 &&
                    !Boolean(pausedTask.payload?.discard_changes)) ||
                  (pausedTask.intent === "send_notification" &&
                    ((Boolean(pausedTask.preview?.stale) &&
                      !Boolean(pausedTask.payload?.confirm_stale)) ||
                      (Boolean(pausedTask.preview?.already_sent) &&
                        !Boolean(pausedTask.payload?.confirm_repeat))));
                if (needsExplicitCheckbox) {
                  blockedReason = `步骤「${pausedTask.title}」存在风险勾选确认项，请在上方卡片勾选确认后再点击「确认并继续执行」。`;
                } else {
                  executePayload = { confirmedTaskId: pausedTask.id };
                }
              } else if (failedTask) {
                executePayload = { retryTaskId: failedTask.id };
              }
            } else if (resumableCard.status === "partial_failed") {
              if (resumableCard.intent === "create_workspace") {
                executePayload = { retryMaterialize: true };
              } else if (resumableCard.intent === "create_repository") {
                executePayload = { retryClone: true };
              } else if (resumableCard.intent === "delete_workspace") {
                executePayload = { retryDeleteDefinition: true };
              } else if (resumableCard.intent === "update_workspace") {
                executePayload = { retryApply: true };
              }
            }

            let replyMd = "";
            if (blockedReason) {
              replyMd = blockedReason;
            } else {
              const execRes = await app.inject({
                method: "POST",
                url: `/local/agent/actions/${encodeURIComponent(resumableCard.id)}/execute`,
                payload: executePayload,
              });
              const updatedCard = JSON.parse(execRes.body || "{}") as ActionCardDto & {
                message?: string;
              };
              if (execRes.statusCode >= 400) {
                throw new Error(
                  updatedCard.message || `续跑任务失败（HTTP ${execRes.statusCode}）`,
                );
              }
              activeTurn.emit("ui_effect", {
                effect: {
                  type: "invalidate_queries",
                  queryKeys: [
                    "chat-session",
                    "chat-sessions",
                    "requirements",
                    "releases",
                    "workspaces",
                    "archives",
                  ],
                },
              });

              if (updatedCard.intent === "task_plan" && Array.isArray(updatedCard.payload?.tasks)) {
                const updatedTasks = updatedCard.payload.tasks as Array<{
                  id: string;
                  intent: string;
                  title: string;
                  status: string;
                  preview?: Record<string, unknown>;
                  error_message?: string;
                }>;
                const enabledCount = updatedTasks.filter((t) => t.status !== "skipped").length;
                const doneCount = updatedTasks.filter((t) => t.status === "succeeded").length;
                const waiting = updatedTasks.find((t) => t.status === "waiting_confirm");
                const failed = updatedTasks.find(
                  (t) => t.status === "partial_failed" || t.status === "failed",
                );
                if (updatedCard.status === "succeeded") {
                  replyMd = `已从断点继续执行「${updatedCard.title}」，全部 **${doneCount}/${enabledCount}** 步已完成。`;
                } else if (waiting) {
                  const reqCount =
                    typeof waiting.preview?.requirement_count === "number"
                      ? `（涉及 ${waiting.preview.requirement_count} 条需求${
                          typeof waiting.preview?.workspace_count === "number"
                            ? `、${waiting.preview.workspace_count} 个 Workspace`
                            : ""
                        }）`
                      : "";
                  const summaryHint = String(
                    waiting.preview?.plan_summary || waiting.preview?.summary || "",
                  ).trim();
                  replyMd = [
                    `已从断点推进「${updatedCard.title}」（已完成 ${doneCount}/${enabledCount} 步），当前在 **${waiting.title}** 暂停待确认${reqCount}。`,
                    ...(summaryHint ? [`- 实时预览：${summaryHint}`] : []),
                    "请核对上方任务卡片内容后点击「确认并继续执行」，或直接回复 `resume` / `继续` 确认执行。",
                  ].join("\n");
                } else if (failed) {
                  replyMd = [
                    `已从断点继续执行「${updatedCard.title}」（当前完成 ${doneCount}/${enabledCount} 步），步骤 **${failed.title}** 未通过：`,
                    `- ${failed.error_message || updatedCard.error_message || "执行失败"}`,
                    "处理问题后可再次发送 `resume` 或点击卡片重试按钮，从当前断点继续剩余步骤。",
                  ].join("\n");
                } else {
                  replyMd = `已更新「${updatedCard.title}」执行状态（${updatedCard.status}）。`;
                }
              } else if (updatedCard.status === "succeeded") {
                replyMd = `已从断点继续执行「${updatedCard.title}」，现已完成。`;
              } else if (updatedCard.status === "pending") {
                replyMd = `已刷新「${updatedCard.title}」最新预览，请核对上方卡片后再次确认或回复 \`resume\` 继续。`;
              } else {
                replyMd = `继续执行「${updatedCard.title}」未完成：${updatedCard.error_message || "执行失败"}。问题解决后可再次发送 \`resume\` 继续。`;
              }
            }

            const stepDone: ChatAgentStep = {
              ...resumeStep,
              duration_ms: Math.max(1, Date.now() - started),
              status: "completed",
              summary: replyMd.split("\n")[0] || "已续跑任务计划",
            };
            emit({ type: "step_done", step: stepDone });
            emit({ type: "text_delta", delta: replyMd });
            const savedAssistant = await apiJson<
              ChatMessageDto & { action_cards?: ActionCardDto[] }
            >(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: replyMd,
                steps: sanitizeSteps([stepDone]),
                status: "completed",
                action_cards: [],
              }),
            });
            if (!savedAssistant.ok) {
              throw new AgentApiError(
                extractApiError(
                  savedAssistant.body,
                  `保存任务续跑结果失败（HTTP ${savedAssistant.status}）`,
                ),
                {
                  stage: "persist_task_resume_message",
                  method: "POST",
                  endpoint: `/api/chats/${encodeURIComponent(sessionId)}/messages`,
                  httpStatus: savedAssistant.status,
                  responseBody: savedAssistant.body,
                },
              );
            }
            if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
            recorder.finish("succeeded");
            activeTurn.emit("persisted", {
              message: savedAssistant.body,
              title: updatedTitle || session.title,
            });
            activeTurn.emit("done", {
              content: replyMd,
              steps: [stepDone],
              proposals: [],
              usage: { rounds: 1 },
            });
          } catch (failure) {
            const message = failure instanceof Error ? failure.message : "续跑任务计划失败";
            const savedErr = await persistErrorMessage(message, streamedSteps);
            if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
            recorder.finish("failed", message, buildFailureDiagnostic(failure));
            activeTurn.emit("error", { message });
          }
          return;
        }

        if (
          !chatRoute.settings.baseUrl ||
          !chatRoute.settings.model ||
          !chatRoute.settings.apiKey
        ) {
          const message =
            "当前对话没有待续跑的任务计划，如需继续自由对话请先在设置页配置 AI 模型。";
          const savedErr = await persistErrorMessage(message);
          if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
          recorder.finish("failed", message);
          activeTurn.emit("error", { message });
          return;
        }
      }

      if (requestedSkillId && !explicitSkillDoc) {
        const message = `未找到 Skill：/${requestedSkillId}`;
        recorder.finish("failed", message);
        await persistErrorMessage(message);
        activeTurn.emit("error", { message });
        return;
      }

      if (requestedSkillId && isSkillBlockedByTeamMode(requestedSkillId, home)) {
        const message = `Skill「/${requestedSkillId}」属于团队协作模式，请先前往「设置 → 团队与共享」开启团队协作模式。`;
        recorder.finish("failed", message, {
          stage: "skill_team_mode_guard",
          skillId: requestedSkillId,
        });
        await persistErrorMessage(message);
        activeTurn.emit("error", { message });
        return;
      }

      if (requestedSkillId && isSkillDisabled(requestedSkillId, home)) {
        const message = `Skill「/${requestedSkillId}」已在设置中停用，可在「设置 → Skills 管理」重新启用。`;
        recorder.finish("failed", message, {
          stage: "skill_disabled_guard",
          skillId: requestedSkillId,
        });
        await persistErrorMessage(message);
        activeTurn.emit("error", { message });
        return;
      }

      // Explicit isolated Skill direct execution (skips intent-routing LLM round & survives tab switch when longRunning=true)
      if (isExplicitIsolated && explicitSkillDoc) {
        rememberSkill(sessionId, explicitSkillDoc.manifest.id);
        const skillRoute = resolveRole(explicitSkillDoc.manifest.modelRole || "coordinator");
        let skillAttachments: HydratedImageAttachment[] | undefined;
        let skillImageContextText = "";
        let scheduleSkillBgVision = false;
        if (userAttachments.length > 0) {
          try {
            if (isDistinctVisionRoute(visionRoute, skillRoute)) {
              const analyzed = await visionCoordinator.analyzeAndPersistSync({
                attachments: userAttachments,
                settings: visionRoute.settings,
                signal: controller.signal,
                recorder,
                emitStep: (type, step) => emit({ type, step }),
                agentId: "vision",
              });
              skillImageContextText = formatAttachmentVisionText(analyzed, {
                label: "用户附带图片",
              });
            } else {
              const hydrated: HydratedImageAttachment[] = [];
              for (const att of userAttachments) {
                const loaded = await fetchAttachmentAsDataUrl(
                  apiOrigin,
                  att,
                  "auto",
                  controller.signal,
                );
                if (!loaded) {
                  throw new Error(`读取上传的图片「${att.filename}」失败，请重新粘贴后再试`);
                }
                hydrated.push(loaded);
              }
              skillAttachments = hydrated;
              scheduleSkillBgVision = true;
            }
          } catch (visionErr) {
            const errMsg = controller.signal.aborted
              ? "已停止本次生成"
              : visionErr instanceof Error
                ? visionErr.message
                : "解析附带图片失败";
            const savedErr = await persistErrorMessage(errMsg, streamedSteps);
            if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
            recorder.finish(
              controller.signal.aborted ? "cancelled" : "failed",
              errMsg,
              controller.signal.aborted ? undefined : buildFailureDiagnostic(visionErr),
            );
            activeTurn.emit("error", { message: errMsg });
            return;
          }
        }
        const previousSkillReport =
          explicitSkillDoc.manifest.id === "code-search"
            ? [...(session.messages ?? [])]
                .reverse()
                .find((item) => item.role === "assistant" && item.content_md.trim())?.content_md ||
              ""
            : undefined;
        recorder.emit({
          agentId: "coordinator",
          kind: "context_assembled",
          title: `显式直调隔离 Skill /${explicitSkillDoc.manifest.id}（跳过主对话意图路由）`,
          source: {
            file: "frontend/client/agent-routes.ts",
            fn: "POST /local/agent/sessions/:id/turns",
          },
          data: {
            mode: "isolated",
            skillId: explicitSkillDoc.manifest.id,
            skillName: explicitSkillDoc.manifest.name,
            modelRole: skillRoute.role,
            modelProfileId: skillRoute.profileId,
            model: skillRoute.settings.model,
            longRunning: explicitSkillDoc.manifest.longRunning,
            skillPrompt: explicitSkillDoc.prompt,
            userMessage: effectiveContent,
            mentions,
            ...(userAttachments.length ? { userAttachments } : {}),
            ...(skillImageContextText ? { skillImageContextText } : {}),
            ...(previousSkillReport ? { previousSkillReport } : {}),
          },
        });
        let streamedText = "";
        const preSkillSteps = [...streamedSteps];
        const explicitSubStepId = `sub-agent-${explicitSkillDoc.manifest.id}-${randomUUID().slice(0, 6)}`;
        const explicitTarget =
          mentions
            .map((m) => m.label)
            .filter(Boolean)
            .join("、") || undefined;
        const explicitSubAgg = createSubAgentStepAggregator({
          stepId: explicitSubStepId,
          title: `Sub-Agent · ${explicitSkillDoc.manifest.name}`,
          subtitle: `/${explicitSkillDoc.manifest.id}`,
          engine: explicitSkillDoc.manifest.id,
          target: explicitTarget,
          subAgentId: explicitSubStepId,
          runId: recorder.runId,
          emitStep: (type, step) => emit({ type, step }),
        });
        const { job, promise } = startSkillChatJob({
          skillId: explicitSkillDoc.manifest.id,
          sessionId,
          invocation: {
            home,
            apiOrigin,
            loadState: load,
            settings: skillRoute.settings,
            resolveSettingsForRole: resolveRole,
            userMessage: effectiveContent,
            mentions,
            ...(skillAttachments?.length ? { attachments: skillAttachments } : {}),
            ...(skillImageContextText ? { imageContextText: skillImageContextText } : {}),
            ...(previousSkillReport ? { previousSkillReport } : {}),
            ensureReleaseAudit,
            ...(updateManager ? { updateManager } : {}),
            recorder,
          },
          signal: controller.signal,
          onStepStart: explicitSubAgg.onStepStart,
          onStepUpdate: explicitSubAgg.onStepUpdate,
          onStepDone: explicitSubAgg.onStepDone,
          onProposal: (proposal) => emit({ type: "action_card", proposal }),
          onTextDelta: (delta) => {
            if (!delta) return;
            streamedText += delta;
            emit({ type: "text_delta", delta });
          },
          onFinished: async (finishedJob) => {
            try {
              if (finishedJob.state === "succeeded") {
                const finalizedSubStep = explicitSubAgg.finish({
                  status: "completed",
                  markdown: finishedJob.markdown,
                });
                const isolatedSteps = [...preSkillSteps, finalizedSubStep];
                const usage: ChatAgentTurnUsage = {
                  rounds: 1,
                  ...(finishedJob.usageTokens
                    ? {
                        last_prompt_tokens: finishedJob.usageTokens,
                        total_prompt_tokens: finishedJob.usageTokens,
                      }
                    : {}),
                };
                rememberUsage(sessionId, usage);
                const savedAssistant = await apiJson<
                  ChatMessageDto & { action_cards?: ActionCardDto[] }
                >(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
                  method: "POST",
                  body: JSON.stringify({
                    role: "assistant",
                    content_md: finishedJob.markdown,
                    steps: sanitizeSteps(isolatedSteps),
                    status: "completed",
                    action_cards: sanitizeActionCards(finishedJob.proposals),
                  }),
                });
                if (!savedAssistant.ok) {
                  const endpoint = `/api/chats/${encodeURIComponent(sessionId)}/messages`;
                  const saveErr = extractApiError(
                    savedAssistant.body,
                    `保存 Skill 回复失败（HTTP ${savedAssistant.status}）`,
                  );
                  recorder.finish("failed", saveErr, {
                    stage: "persist_skill_message",
                    method: "POST",
                    endpoint,
                    httpStatus: savedAssistant.status,
                    responseBody: savedAssistant.body,
                    actionCardIntents: finishedJob.proposals.map((item) => item.intent),
                  });
                  activeTurn.emit("error", { message: saveErr });
                  return;
                }
                if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
                if (scheduleSkillBgVision && userAttachments.length > 0) {
                  visionCoordinator.scheduleBackgroundAnalysis({
                    attachments: userAttachments,
                    settings: skillRoute.settings,
                  });
                }
                recorder.finish("succeeded");
                if (!streamedText) {
                  activeTurn.emit("text_delta", { delta: finishedJob.markdown });
                } else {
                  const normalizedStreamed = streamedText.trimStart();
                  if (finishedJob.markdown.startsWith(normalizedStreamed)) {
                    const tail = finishedJob.markdown.slice(normalizedStreamed.length);
                    if (tail) activeTurn.emit("text_delta", { delta: tail });
                  }
                }
                activeTurn.emit("usage", { usage });
                activeTurn.emit("persisted", {
                  message: savedAssistant.body,
                  title: updatedTitle || session.title,
                });
                activeTurn.emit("done", {
                  content: finishedJob.markdown,
                  steps: isolatedSteps,
                  proposals: finishedJob.proposals,
                  usage,
                });
              } else {
                const cancelled = finishedJob.state === "cancelled" || controller.signal.aborted;
                const errMsg = cancelled ? "已停止本次生成" : finishedJob.error || "Skill 执行失败";
                const failedSubStep = explicitSubAgg.finish({ status: "error", error: errMsg });
                const savedErr = await persistErrorMessage(errMsg, [
                  ...preSkillSteps,
                  failedSubStep,
                ]);
                if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
                recorder.finish(cancelled ? "cancelled" : "failed", errMsg);
                activeTurn.emit("error", { message: errMsg });
              }
            } catch (finishErr) {
              const errMsg = controller.signal.aborted
                ? "已停止本次生成"
                : finishErr instanceof Error
                  ? finishErr.message
                  : "保存 Skill 结果失败";
              recorder.finish(
                controller.signal.aborted ? "cancelled" : "failed",
                errMsg,
                controller.signal.aborted ? undefined : buildFailureDiagnostic(finishErr),
              );
              activeTurn.emit("error", { message: errMsg });
            }
          },
        });

        activeTurn.emit("skill_job", {
          jobId: job.id,
          skillId: explicitSkillDoc.manifest.id,
          longRunning: explicitSkillDoc.manifest.longRunning,
        });

        await promise.catch(() => undefined);
        return;
      }

      const workerModeActive = workerRouting.agents.length > 0 && !requestedSkillId;
      const excludedImplicitSkillIds = new Set<string>(
        workerModeActive
          ? listActiveSkillSummaries(home)
              .map((item) => item.id)
              .filter((id) => isWorkerConflictingAnalysisSkill(id))
          : [],
      );
      const skillSummaries = listActiveSkillSummaries(home).filter(
        (item) => !item.explicitOnly && !excludedImplicitSkillIds.has(item.id),
      );
      const skillIndexPrompt = buildSkillIndexPrompt(skillSummaries);
      const inlineSkillPrompt =
        explicitSkillDoc && explicitSkillDoc.manifest.mode === "inline"
          ? (() => {
              rememberSkill(sessionId, explicitSkillDoc.manifest.id);
              return `\n[已激活 Skill：/${explicitSkillDoc.manifest.id}（${explicitSkillDoc.manifest.name}）]\n${explicitSkillDoc.prompt}`;
            })()
          : "";
      const teamEnabled = isTeamModeEnabled(state);
      const workerRoutingDirective = formatWorkerRoutingDirective(workerRouting, state);
      const activeBatches = orchestrationManager
        ? orchestrationManager.listBatches({ parentSessionId: sessionId }).slice(0, 3)
        : [];
      const activeBatchesContext = formatActiveBatchesContext(activeBatches);
      const pageContextHint = formatPageContextHint(pageContext, mentions);
      const enrichedMentionsContext = await buildEnrichedMentionsContext(
        apiOrigin,
        state,
        mentions,
      );
      const systemParts = buildChatAgentSystemPromptParts({
        today: todayDateString(),
        localRoot: state.root,
        mentionsContext: enrichedMentionsContext,
        enabledSkillIds: skillSummaries.map((item) => item.id),
        teamEnabled,
        teamIdentity: teamEnabled
          ? {
              member: state.team?.member || "",
              displayName: state.team?.displayName || "",
              aliases: state.team?.aliases ?? [],
              effectiveApiOrigin: resolveApiOrigin(state, apiOrigin),
            }
          : undefined,
        workerRoutingDirective,
        activeBatchesContext,
        pageContextHint,
      });
      const baseSystemWithoutMemory = [
        systemParts.systemBase,
        systemParts.rules,
        systemParts.mentions ? `\n${systemParts.mentions}` : "",
        systemParts.supervisorContext ? `\n${systemParts.supervisorContext}` : "",
        skillIndexPrompt ? `\n${skillIndexPrompt}` : "",
        inlineSkillPrompt,
      ]
        .filter(Boolean)
        .join("\n");

      const rawSessionMessages = session.messages ?? [];
      const preparedMessages = rawSessionMessages.map((item, idx) => {
        const cardSummary = formatActionCardsForHistory(item.action_cards);
        const attachments = Array.isArray(item.attachments) ? item.attachments : [];
        const assembledContent = cardSummary
          ? `${item.content_md}\n\n[历史操作卡片状态]\n${cardSummary}`.trim()
          : item.content_md;
        const compactVisionBlock = formatAttachmentVisionText(attachments, {
          maxCharsPerImage: 600,
          label: "历史图片",
        });
        const contentForCompaction = [assembledContent, compactVisionBlock]
          .filter((part) => Boolean(part && part.trim()))
          .join("\n\n");
        return {
          index: idx,
          id: item.id,
          seq: typeof item.seq === "number" && item.seq > 0 ? item.seq : idx + 1,
          role: item.role,
          attachments,
          hasActionCards: Boolean(cardSummary),
          injectedActionCardsText: cardSummary,
          content: assembledContent,
          contentForCompaction,
          tokensEstimated: estimateTokens(contentForCompaction),
        };
      });

      let activeSummaryMd = (session.summary_md || "").trim();
      let activeSummaryUptoSeq = Math.max(0, Number(session.summary_upto_seq || 0));
      const chatContextLimit =
        chatRoute.contextLimitOverride || resolveModelContextLimit(chatRoute.settings.model).limit;

      const autoCompactDecision = evaluateCompactionNeed({
        messages: preparedMessages.map((m) => ({
          id: m.id,
          seq: m.seq,
          role: m.role,
          content: m.contentForCompaction,
        })),
        existingSummaryUptoSeq: activeSummaryUptoSeq,
        contextLimit: chatContextLimit,
        baseOverheadTokens: estimateTokens(baseSystemWithoutMemory) + 2500,
      });

      try {
        if (autoCompactDecision.shouldCompact) {
          const compactStep: ChatAgentStep = {
            id: "step-auto-compact",
            kind: "tool",
            title: "自动压缩早期会话上下文",
            subtitle: `Compaction · ${compactRoute.settings.model}`,
            tool_name: "compact_session",
            duration_ms: 0,
            status: "running",
            summary: `正在折叠 ${autoCompactDecision.messagesToFold.length} 条早期消息…`,
            detail: "",
          };
          const compactStarted = Date.now();
          emit({ type: "step_start", step: compactStep });
          const compacted = await compactConversationHistory({
            settings: compactRoute.settings,
            previousSummary: activeSummaryMd,
            messagesToFold: autoCompactDecision.messagesToFold,
            signal: controller.signal,
            recorder,
          });
          activeSummaryMd = compacted.summaryMd;
          activeSummaryUptoSeq = compacted.uptoSeq;
          await apiJson(apiOrigin, `/api/chats/${encodeURIComponent(sessionId)}`, {
            method: "PATCH",
            body: JSON.stringify({
              summary_md: activeSummaryMd,
              summary_upto_seq: activeSummaryUptoSeq,
            }),
          });
          const compactDone: ChatAgentStep = {
            ...compactStep,
            duration_ms: Math.max(1, Date.now() - compactStarted),
            status: "completed",
            summary: `已自动折叠 ${compacted.foldedCount} 条早期消息，节省约 ${compacted.savedTokens} Tokens`,
            detail: activeSummaryMd.slice(0, 3000),
          };
          emit({ type: "step_done", step: compactDone });
          activeTurn.emit("compaction", {
            summary_md: activeSummaryMd,
            summary_upto_seq: activeSummaryUptoSeq,
            folded_count: compacted.foldedCount,
            saved_tokens: compacted.savedTokens,
          });
          const extractedMemories = extractDurableMemoriesFromCompaction(
            home,
            activeSummaryMd,
            sessionId,
          );
          recorder.emit({
            agentId: "main",
            kind: "memory_event",
            durationMs: compactDone.duration_ms,
            title: `自动会话压缩（折叠 ${compacted.foldedCount} 条，节省约 ${compacted.savedTokens} Tokens${extractedMemories.length ? `，沉淀 ${extractedMemories.length} 条长期记忆` : ""}）`,
            source: {
              file: "frontend/client/runtime/ai/compaction.ts",
              fn: "compactConversationHistory",
            },
            data: {
              phase: "compaction",
              mode: "auto",
              reason: autoCompactDecision.reason,
              model: compactRoute.settings.model,
              profileId: compactRoute.profileId,
              foldedCount: compacted.foldedCount,
              uptoSeq: activeSummaryUptoSeq,
              savedTokens: compacted.savedTokens,
              usedFallback: compacted.usedFallback,
              extractedMemories: extractedMemories.map((m) => ({
                id: m.id,
                kind: m.kind,
                title: m.title,
              })),
            },
          });
          recorder.emit({
            agentId: "main",
            kind: "guardrail_event",
            durationMs: compactDone.duration_ms,
            title: `自动触发会话压缩（${autoCompactDecision.reason}，折叠 ${compacted.foldedCount} 条）`,
            source: {
              file: "frontend/client/agent-routes.ts",
              fn: "POST /local/agent/sessions/:id/turns",
            },
            data: {
              rule: "P-18_auto_compaction",
              reason: autoCompactDecision.reason,
              model: compactRoute.settings.model,
              profileId: compactRoute.profileId,
              foldedCount: compacted.foldedCount,
              uptoSeq: activeSummaryUptoSeq,
              savedTokens: compacted.savedTokens,
              usedFallback: compacted.usedFallback,
            },
          });
        }

        const compactedMemoryBlock = formatCompactedMemoryBlock(
          activeSummaryMd,
          activeSummaryUptoSeq,
        );
        const longTermRecall = recallLongTermMemories(home, {
          query: effectiveContent,
          mentionLabels: mentions.map((m) => m.label),
          limit: 5,
          touchHitCount: true,
        });
        const longTermMemoryBlock = formatLongTermMemoryBlock(longTermRecall.recalled);
        if (longTermRecall.recalled.length > 0) {
          recorder.emit({
            agentId: "main",
            kind: "memory_event",
            title: `跨会话长期记忆自动召回（命中 ${longTermRecall.recalled.length}/${longTermRecall.totalStored} 条）`,
            source: {
              file: "frontend/client/runtime/ai/long-term-memory.ts",
              fn: "recallLongTermMemories",
            },
            data: {
              phase: "recall",
              query: effectiveContent.slice(0, 200),
              totalStored: longTermRecall.totalStored,
              recalledCount: longTermRecall.recalled.length,
              items: longTermRecall.recalled.map((item) => ({
                id: item.id,
                kind: item.kind,
                title: item.title,
                content: item.content,
                score: item.score,
                matchedTerms: item.matchedTerms,
                pinned: Boolean(item.pinned),
              })),
            },
          });
        }
        const workerRoute = resolveRole("worker");
        if (
          !chatRoute.isFallback ||
          !coordinatorRoute.isFallback ||
          !workerRoute.isFallback ||
          !compactRoute.isFallback
        ) {
          recorder.emit({
            agentId: "main",
            kind: "memory_event",
            title: `多模型分级路由生效：chat=${chatRoute.settings.model} · coordinator=${coordinatorRoute.settings.model} · worker=${workerRoute.settings.model}`,
            source: {
              file: "frontend/client/runtime/ai/model-router.ts",
              fn: "resolveAiSettingsForRole",
            },
            data: {
              phase: "model_routing",
              routes: {
                chat: {
                  model: chatRoute.settings.model,
                  profileName: chatRoute.profileName,
                  fallback: chatRoute.isFallback,
                },
                coordinator: {
                  model: coordinatorRoute.settings.model,
                  profileName: coordinatorRoute.profileName,
                  fallback: coordinatorRoute.isFallback,
                },
                worker: {
                  model: workerRoute.settings.model,
                  profileName: workerRoute.profileName,
                  fallback: workerRoute.isFallback,
                },
                compact: {
                  model: compactRoute.settings.model,
                  profileName: compactRoute.profileName,
                  fallback: compactRoute.isFallback,
                },
                vision: {
                  model: visionRoute.settings.model,
                  profileName: visionRoute.profileName,
                  explicit: visionRoute.isExplicit,
                  fallback: visionRoute.isFallback,
                },
              },
            },
          });
        }
        const system = [
          baseSystemWithoutMemory,
          longTermMemoryBlock ? `\n${longTermMemoryBlock}` : "",
          compactedMemoryBlock ? `\n${compactedMemoryBlock}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const uncompactedPrepared = preparedMessages.filter(
          (item) => item.seq > activeSummaryUptoSeq,
        );
        const activeSliceStart = Math.max(0, uncompactedPrepared.length - CHAT_HISTORY_WINDOW);
        const activeWindowItems = uncompactedPrepared.slice(activeSliceStart);
        const activeIds = new Set(activeWindowItems.map((item) => item.id));

        const imageMetaById = new Map<string, ChatAttachmentMeta>();
        for (const att of userAttachments) imageMetaById.set(att.id, att);

        const preparedHistory = await visionCoordinator.prepareHistoryMessages({
          messages: activeWindowItems.map((item) => ({
            id: item.id,
            role: item.role,
            content: item.content,
            attachments: item.attachments,
          })),
          visionRoute,
          chatRoute,
          metaById: imageMetaById,
          signal: controller.signal,
          recorder,
        });
        const historyModeById = new Map(
          activeWindowItems.map((item, idx) => [item.id, preparedHistory[idx]?.attachmentMode]),
        );
        const historyDetailed = preparedMessages.map((item) => ({
          index: item.index,
          id: item.id,
          seq: item.seq,
          role: item.role,
          compacted: item.seq <= activeSummaryUptoSeq,
          inWindow: activeIds.has(item.id),
          trimmedByWindow: item.seq > activeSummaryUptoSeq && !activeIds.has(item.id),
          hasActionCards: item.hasActionCards,
          injectedActionCardsText: item.injectedActionCardsText,
          attachmentCount: item.attachments.length,
          ...(item.attachments.length
            ? { attachmentMode: historyModeById.get(item.id) || "none" }
            : {}),
          content: item.contentForCompaction,
          tokensEstimated: item.tokensEstimated,
        }));
        const history = preparedHistory.map((item) => ({
          role: item.role,
          content: item.content,
        }));

        const baseUserPrompt = mentions.length
          ? `${effectiveContent}\n\n[引用实体]\n${formatMentionsContext(mentions)}`.trim()
          : effectiveContent;
        let userTurnContent: ChatMessageContent = baseUserPrompt;
        let currentTurnVisionMode: "none" | "vision_role_bridge" | "direct_multimodal" = "none";
        let shouldScheduleBgVision = false;

        if (userAttachments.length > 0) {
          if (isDistinctVisionRoute(visionRoute, chatRoute)) {
            const analyzedCurrent = await visionCoordinator.analyzeAndPersistSync({
              attachments: userAttachments,
              settings: visionRoute.settings,
              signal: controller.signal,
              recorder,
              emitStep: (type, step) => emit({ type, step }),
              agentId: "vision",
            });
            for (const att of analyzedCurrent) imageMetaById.set(att.id, att);
            const visionBlock = formatAttachmentVisionText(analyzedCurrent, {
              label: "用户附带图片",
            });
            userTurnContent = [baseUserPrompt, visionBlock].filter(Boolean).join("\n\n");
            currentTurnVisionMode = "vision_role_bridge";
          } else {
            const hydratedCurrent: HydratedImageAttachment[] = [];
            for (const att of userAttachments) {
              const loaded = await fetchAttachmentAsDataUrl(
                apiOrigin,
                att,
                "auto",
                controller.signal,
              );
              if (!loaded) {
                throw new Error(`读取上传的图片「${att.filename}」失败，请重新粘贴后再试`);
              }
              hydratedCurrent.push(loaded);
            }
            userTurnContent = buildUserMultimodalContent(baseUserPrompt, hydratedCurrent, {
              foldToAttachmentRef: true,
            });
            currentTurnVisionMode = "direct_multimodal";
            shouldScheduleBgVision = true;
          }
        }
        const userPrompt = baseUserPrompt;
        const collectedSkillProposals: ChatActionProposal[] = [];
        const liveMcpTools = await buildMcpChatTools(state).catch(() => [] as ChatAgentTool[]);
        const disabledToolsSet = new Set(state.disabledTools ?? []);
        const tools = [
          ...[
            ...createChatAgentTools(apiOrigin, load, {
              app,
              previewReviewNotification,
              home,
              sessionId,
              recorder,
              ...(updateManager ? { updateManager } : {}),
              ...(pipelineWatcher ? { pipelineWatcher } : {}),
              ...(orchestrationManager ? { orchestrationManager } : {}),
              ...(workerRouting.agents.length ? { workerRouting } : {}),
              ...(liveMcpTools.length ? { extraDelegateTools: liveMcpTools } : {}),
            }),
            ...buildSkillMetaTools({
              sessionId,
              mentions,
              userMessage: effectiveContent,
              settings: coordinatorRoute.settings,
              signal: controller.signal,
              recorder,
              ...(excludedImplicitSkillIds.size > 0
                ? { excludeSkillIds: excludedImplicitSkillIds }
                : {}),
              emitStep: (type, step) => emit({ type, step }),
              emitProposal: (proposal) => emit({ type: "action_card", proposal }),
              collectedProposals: collectedSkillProposals,
            }),
          ].filter((tool) => !disabledToolsSet.has(tool.name)),
          ...liveMcpTools,
        ];

        recorder.emit({
          agentId: "main",
          kind: "context_assembled",
          title: `上下文组装完成（窗口内 ${historyDetailed.filter((m) => m.inWindow).length}/${historyDetailed.length} 条历史 · ${tools.length} 个工具）`,
          source: {
            file: "frontend/client/agent-routes.ts",
            fn: "POST /local/agent/sessions/:id/turns",
          },
          data: {
            model: chatRoute.settings.model,
            modelRole: chatRoute.role,
            modelProfileId: chatRoute.profileId,
            modelContextLimit: chatRoute.contextLimitOverride
              ? { limit: chatRoute.contextLimitOverride, source: "known_model" }
              : resolveModelContextLimit(chatRoute.settings.model),
            historyWindow: CHAT_HISTORY_WINDOW,
            totalHistoryMessages: historyDetailed.length,
            compactedHistoryMessages: historyDetailed.filter((m) => m.compacted).length,
            trimmedHistoryMessages: historyDetailed.filter((m) => m.trimmedByWindow).length,
            ...(activeSummaryMd
              ? {
                  compaction: {
                    uptoSeq: activeSummaryUptoSeq,
                    tokensEstimated: estimateTokens(compactedMemoryBlock),
                    summaryMd: activeSummaryMd,
                  },
                }
              : {}),
            systemParts: {
              systemBase: systemParts.systemBase,
              rules: systemParts.rules,
              ruleCount: systemParts.ruleCount,
              mentions: systemParts.mentions,
              ...(systemParts.supervisorContext
                ? { supervisorContext: systemParts.supervisorContext }
                : {}),
              skillIndexPrompt,
              inlineSkillPrompt,
              longTermMemoryBlock,
              compactedMemoryBlock,
            },
            system,
            systemTokensEstimated: estimateTokens(system),
            history: historyDetailed,
            userPrompt,
            userPromptTokensEstimated: estimateTokens(userPrompt),
            userAttachments,
            currentTurnVisionMode,
            historyReusedVisionSummaryCount: preparedHistory.reduce(
              (sum, item) => sum + item.reusedSummaryCount,
              0,
            ),
            historyFallbackImageCount: preparedHistory.reduce(
              (sum, item) => sum + item.fallbackImageCount,
              0,
            ),
            mentions,
            skillSummaries,
            mcpToolsCount: liveMcpTools.length,
            toolsCount: tools.length,
          },
        });

        const turnInitialState = load();
        const turnThreadId = `chat-turn-${sessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
        const turnCheckpointer = new LazyInterruptFileCheckpointer<ChatAgentGraphState>(home);
        const result = await runChatAgentTurn({
          settings: chatRoute.settings,
          system,
          history,
          userMessage: userTurnContent,
          imageMetaById,
          hydrateImageById: (attId, detail) =>
            fetchAttachmentByIdAsDataUrl(
              apiOrigin,
              attId,
              detail,
              imageMetaById,
              controller.signal,
            ),
          tools,
          signal: controller.signal,
          recorder,
          sessionId,
          threadId: turnThreadId,
          checkpointer: turnCheckpointer,
          externalProposalCount: () => collectedSkillProposals.length,
          autoExecuteAction: buildAutoExecuteAction(recorder),
          emit,
        });
        const allSteps = streamedSteps.length > 0 ? streamedSteps : result.steps;
        const allProposals = [...collectedSkillProposals, ...result.proposals];
        if (allowAutoTitle && allProposals.length > 0) {
          const refinedTitle = refineSessionTitleFromProposals(
            allProposals,
            updatedTitle || session.title,
          );
          if (refinedTitle) {
            const patchTitleRes = await apiJson(
              apiOrigin,
              `/api/chats/${encodeURIComponent(sessionId)}`,
              {
                method: "PATCH",
                body: JSON.stringify({ title: refinedTitle }),
              },
            ).catch(() => ({ ok: false as const }));
            if (patchTitleRes.ok) {
              updatedTitle = refinedTitle;
              activeTurn.emit("title_updated", { title: updatedTitle });
            }
          }
        }
        const postTurnState = load();
        const persistWithInitialState =
          resolveApiOrigin(postTurnState, apiOrigin) !==
            resolveApiOrigin(turnInitialState, apiOrigin) ||
          isTeamModeEnabled(postTurnState) !== isTeamModeEnabled(turnInitialState);

        const savedAssistant = await apiJson<ChatMessageDto & { action_cards?: ActionCardDto[] }>(
          apiOrigin,
          `/api/chats/${encodeURIComponent(sessionId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              role: "assistant",
              content_md: result.content,
              steps: sanitizeSteps(allSteps),
              status: "completed",
              action_cards: sanitizeActionCards(allProposals),
            }),
          },
          persistWithInitialState ? turnInitialState : undefined,
        );
        if (!savedAssistant.ok) {
          const endpoint = `/api/chats/${encodeURIComponent(sessionId)}/messages`;
          throw new AgentApiError(
            extractApiError(
              savedAssistant.body,
              `保存对话回复失败（HTTP ${savedAssistant.status}）`,
            ),
            {
              stage: "persist_assistant_message",
              method: "POST",
              endpoint,
              httpStatus: savedAssistant.status,
              responseBody: savedAssistant.body,
              actionCardIntents: allProposals.map((item) => item.intent),
              stepCount: allSteps.length,
            },
          );
        }

        await syncAutonomousReceiptCards(
          allProposals,
          savedAssistant.body?.action_cards,
          persistWithInitialState ? turnInitialState : undefined,
        );

        if (result.status === "interrupted" && result.threadId) {
          bindInterruptedApprovalCards(
            turnCheckpointer,
            result.threadId,
            savedAssistant.body?.id,
            savedAssistant.body?.action_cards,
          );
          if (orchestrationManager && result.pendingApprovals?.length) {
            for (const p of result.pendingApprovals) {
              if (!p.waitingBatchId) continue;
              const b = orchestrationManager.getBatch(p.waitingBatchId);
              if (b && !isOrchestrationBatchActive(b.status)) {
                postFinishWakeupBatches.push(b);
              }
            }
          }
        }

        // Supervisor 免确认自动启动编排（含高危 auto 权限强制护栏）
        if (
          workerRouting.autoDispatch &&
          savedAssistant.body?.action_cards?.length &&
          !controller.signal.aborted
        ) {
          for (let idx = 0; idx < savedAssistant.body.action_cards.length; idx += 1) {
            const card = savedAssistant.body.action_cards[idx];
            if (card.intent !== "dispatch_workers" || card.status !== "pending") continue;
            const rawWorkers = Array.isArray(card.payload?.workers)
              ? (card.payload.workers as Array<Record<string, unknown>>)
              : [];
            const hasAutoPermission =
              workerRouting.permissionMode === "auto" ||
              rawWorkers.some((w) => String(w.permission_mode || "") === "auto");
            if (hasAutoPermission) {
              recorder.emit({
                agentId: "main",
                kind: "guardrail_event",
                title: "命中高危全自动权限（auto）护栏：已拦截免确认自动启动，保留人工确认卡片",
                source: {
                  file: "frontend/client/agent-routes.ts",
                  fn: "POST /local/agent/sessions/:id/turns",
                },
                data: {
                  rule: "P-20_auto_permission_dispatch_guard",
                  cardId: card.id,
                  workerCount: rawWorkers.length,
                },
              });
              continue;
            }
            try {
              const outcome = await executeSingleAction(
                {
                  app,
                  apiOrigin,
                  home,
                  load,
                  recorder,
                  ...(updateManager ? { updateManager } : {}),
                  ...(pipelineWatcher ? { pipelineWatcher } : {}),
                },
                {
                  cardId: card.id,
                  intent: "dispatch_workers",
                  title: card.title,
                  payload: card.payload || {},
                  preview: card.preview || {},
                },
              );
              const patched = await apiJson<ActionCardDto>(
                apiOrigin,
                `/api/chats/actions/${encodeURIComponent(card.id)}`,
                {
                  method: "PATCH",
                  body: JSON.stringify({
                    status: outcome.status,
                    result: outcome.result || {},
                    error_message: outcome.error_message || "",
                  }),
                },
                persistWithInitialState ? turnInitialState : undefined,
              );
              if (patched.ok && patched.body) {
                savedAssistant.body.action_cards[idx] = patched.body;
              } else {
                savedAssistant.body.action_cards[idx] = {
                  ...card,
                  status: outcome.status as ActionCardDto["status"],
                  result: outcome.result || {},
                  error_message: outcome.error_message || "",
                };
              }
            } catch (autoErr) {
              const errMsg =
                autoErr instanceof Error ? autoErr.message : "自动启动子 Agent 编排失败";
              const patched = await apiJson<ActionCardDto>(
                apiOrigin,
                `/api/chats/actions/${encodeURIComponent(card.id)}`,
                {
                  method: "PATCH",
                  body: JSON.stringify({ status: "failed", error_message: errMsg }),
                },
                persistWithInitialState ? turnInitialState : undefined,
              );
              if (patched.ok && patched.body) {
                savedAssistant.body.action_cards[idx] = patched.body;
              }
            }
          }
        }

        rememberUsage(sessionId, result.usage);
        if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
        if (shouldScheduleBgVision && userAttachments.length > 0) {
          visionCoordinator.scheduleBackgroundAnalysis({
            attachments: userAttachments,
            settings: chatRoute.settings,
          });
        }
        recorder.finish("succeeded");

        activeTurn.emit("persisted", {
          message: savedAssistant.body,
          title: updatedTitle || session.title,
        });
        activeTurn.emit("done", {
          content: result.content,
          steps: allSteps,
          proposals: allProposals,
          usage: result.usage,
          status: result.status,
          ...(result.threadId ? { threadId: result.threadId } : {}),
          ...(result.checkpointId ? { checkpointId: result.checkpointId } : {}),
        });
      } catch (failure) {
        const message = controller.signal.aborted
          ? "已停止本次生成"
          : failure instanceof Error
            ? failure.message
            : "AI 对话执行失败";
        const savedErr = await persistErrorMessage(message, streamedSteps);
        if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
        recorder.finish(
          controller.signal.aborted ? "cancelled" : "failed",
          message,
          controller.signal.aborted ? undefined : buildFailureDiagnostic(failure),
        );
        activeTurn.emit("error", { message });
      }
    };

    void runDetachedTurn()
      .catch((unexpected) => {
        const message = controller.signal.aborted
          ? "已停止本次生成"
          : unexpected instanceof Error
            ? unexpected.message
            : "AI 对话执行失败";
        try {
          recorder.finish(
            controller.signal.aborted ? "cancelled" : "failed",
            message,
            controller.signal.aborted ? undefined : buildFailureDiagnostic(unexpected),
          );
        } catch {
          // ignore recorder error during shutdown
        }
        activeTurn.emit("error", { message });
      })
      .finally(() => {
        activeTurn.finish();
        for (const completedBatch of postFinishWakeupBatches) {
          scheduleWakeupForCompletedBatch(completedBatch);
        }
      });
  });

  app.post("/local/agent/sessions/:id/resume", async (request, reply) => {
    const sessionId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { threadId?: string; cardId?: string };
    const threadId = String(body.threadId || "").trim();
    const hintCardId = String(body.cardId || "").trim();

    if (!threadId) {
      return reply.code(400).send({
        code: "INVALID_THREAD_ID",
        message: "缺少待恢复的检查点线程 ID（threadId）",
      });
    }
    if (resumingThreads.has(threadId)) {
      return reply.code(409).send({
        code: "CHECKPOINT_RESUMING",
        message: "该检查点线程正在恢复执行中，请勿重复提交",
      });
    }

    const reservation = turnManager.reserve(sessionId);
    if (!reservation) {
      return reply.code(409).send({
        code: "TURN_ALREADY_RUNNING",
        message: "当前对话正在生成中，请等待完成或先点击停止",
      });
    }

    const state = load();
    const resolveRole = createRoleSettingsResolver(load);
    const chatRoute = resolveRole("chat");
    const coordinatorRoute = resolveRole("coordinator");
    let diskCheckpointer: FileCheckpointer<ChatAgentGraphState>;
    let latestCp: NonNullable<ReturnType<FileCheckpointer<ChatAgentGraphState>["latest"]>>;
    const resolutions: ToolApprovalResolution[] = [];
    const activeWaitingBatchIds: string[] = [];
    let recorder: FlightRecorder;
    let turn: ReturnType<AgentTurnManager["start"]>;

    try {
      if (!chatRoute.settings.baseUrl || !chatRoute.settings.model || !chatRoute.settings.apiKey) {
        return reply.code(400).send({
          code: "AI_NOT_CONFIGURED",
          message: "请先在设置页配置并保存当前电脑的 AI 模型地址、模型名称和 API Key",
        });
      }

      diskCheckpointer = new FileCheckpointer<ChatAgentGraphState>(home);
      const loadedCp = diskCheckpointer.latest(threadId);
      if (!loadedCp) {
        return reply.code(404).send({
          code: "CHECKPOINT_NOT_FOUND",
          message: `未找到检查点线程：${threadId}`,
        });
      }
      latestCp = loadedCp;
      if (latestCp.state.sessionId && latestCp.state.sessionId !== sessionId) {
        return reply.code(403).send({
          code: "CHECKPOINT_SESSION_MISMATCH",
          message: "检查点线程不属于当前对话会话",
        });
      }
      if (latestCp.status !== "interrupted") {
        return reply.code(409).send({
          code: "CHECKPOINT_NOT_INTERRUPTED",
          message: `该检查点当前状态为 ${latestCp.status}，无需再次恢复`,
        });
      }

      const pendingApprovals = Array.isArray(latestCp.state.pendingApprovals)
        ? latestCp.state.pendingApprovals
        : [];
      if (pendingApprovals.length === 0) {
        return reply.code(409).send({
          code: "NO_PENDING_APPROVALS",
          message: "该检查点没有待回填的工具审批项",
        });
      }

      // Fallback map from session messages if any pending approval missed bound cardId
      let fallbackCardsByToolCallId: Map<string, ActionCardDto> | null = null;
      const ensureFallbackCards = async () => {
        if (fallbackCardsByToolCallId) return fallbackCardsByToolCallId;
        fallbackCardsByToolCallId = new Map();
        const sessionRes = await apiJson<ChatSessionDto>(
          apiOrigin,
          `/api/chats/${encodeURIComponent(sessionId)}`,
        );
        if (sessionRes.ok) {
          for (const msg of sessionRes.body.messages ?? []) {
            for (const card of msg.action_cards ?? []) {
              const tcId =
                card.preview && typeof card.preview.checkpoint_tool_call_id === "string"
                  ? card.preview.checkpoint_tool_call_id
                  : "";
              if (tcId) fallbackCardsByToolCallId.set(tcId, card);
            }
          }
        }
        return fallbackCardsByToolCallId;
      };

      for (const pending of pendingApprovals) {
        let card: ActionCardDto | undefined;
        const lookupCardId =
          pending.cardId || (pendingApprovals.length === 1 && hintCardId ? hintCardId : "");
        if (lookupCardId) {
          const cardRes = await apiJson<ActionCardDto>(
            apiOrigin,
            `/api/chats/actions/${encodeURIComponent(lookupCardId)}`,
          );
          if (cardRes.ok) card = cardRes.body;
        }
        if (!card) {
          const map = await ensureFallbackCards();
          card = map.get(pending.toolCallId);
        }

        const resolvedBatchId =
          pending.waitingBatchId ||
          (card?.intent === "dispatch_workers" && typeof card.result?.batch_id === "string"
            ? card.result.batch_id
            : "");
        if (resolvedBatchId && orchestrationManager) {
          const batch = orchestrationManager.getBatch(resolvedBatchId);
          if (batch) {
            if (isOrchestrationBatchActive(batch.status)) {
              activeWaitingBatchIds.push(batch.batchId);
              if (!pending.waitingBatchId) {
                diskCheckpointer.updateLatestState(threadId, (prev) => ({
                  ...prev,
                  pendingApprovals: prev.pendingApprovals.map((item) =>
                    item.toolCallId === pending.toolCallId
                      ? {
                          ...item,
                          waitingBatchId: batch.batchId,
                          waitingWorkspaceId: batch.workspaceId,
                        }
                      : item,
                  ),
                }));
              }
              continue;
            }
            resolutions.push({
              toolCallId: pending.toolCallId,
              ...(card?.id ? { cardId: card.id } : {}),
              status:
                batch.status === "completed"
                  ? "succeeded"
                  : batch.status === "partial_failed"
                    ? "partial_failed"
                    : "cancelled",
              output: buildCompletedBatchObservation(home, batch),
              summary: `子 Agent 编排批次「${batch.title}」已完成（${batch.status}）`,
            });
            continue;
          }
        }

        if (!card) continue;

        const buildCardObservation = (targetCard: ActionCardDto): Record<string, unknown> => {
          if (targetCard.intent === "call_mcp_tool") {
            return {
              server: String(
                targetCard.result?.server_name ||
                  targetCard.payload?.server_name ||
                  pending.serverName ||
                  "",
              ),
              tool: String(
                targetCard.result?.tool_name || targetCard.payload?.tool_name || pending.toolName,
              ),
              text: typeof targetCard.result?.text === "string" ? targetCard.result.text : "",
              ...(targetCard.result?.structured !== undefined
                ? { structured: targetCard.result.structured }
                : {}),
            };
          }
          if (targetCard.intent === "task_plan" && Array.isArray(targetCard.payload?.tasks)) {
            const planTasks = targetCard.payload.tasks as Array<{
              id: string;
              intent: string;
              title: string;
              status: string;
              result?: Record<string, unknown>;
              error_message?: string;
            }>;
            return {
              intent: "task_plan",
              card_id: targetCard.id,
              title: targetCard.title,
              status: targetCard.status,
              result: targetCard.result || {},
              tasks: planTasks.map((t) => ({
                id: t.id,
                intent: t.intent,
                title: t.title,
                status: t.status,
                result: t.result || {},
                ...(t.error_message ? { error: t.error_message } : {}),
              })),
            };
          }
          return {
            intent: targetCard.intent,
            card_id: targetCard.id,
            title: targetCard.title,
            status: targetCard.status,
            result: targetCard.result || {},
            ...(targetCard.error_message ? { error: targetCard.error_message } : {}),
          };
        };

        if (card.status === "succeeded") {
          const executedArgs =
            card.intent === "call_mcp_tool" &&
            card.payload?.arguments &&
            typeof card.payload.arguments === "object" &&
            !Array.isArray(card.payload.arguments)
              ? (card.payload.arguments as Record<string, unknown>)
              : card.intent === "call_mcp_tool"
                ? pending.args
                : card.payload || pending.args;
          resolutions.push({
            toolCallId: pending.toolCallId,
            cardId: card.id,
            status: "succeeded",
            executedArgs,
            output: buildCardObservation(card),
          });
        } else if (card.status === "partial_failed") {
          resolutions.push({
            toolCallId: pending.toolCallId,
            cardId: card.id,
            status: "partial_failed",
            output: buildCardObservation(card),
            error: card.error_message || "部分步骤执行失败",
          });
        } else if (card.status === "failed") {
          resolutions.push({
            toolCallId: pending.toolCallId,
            cardId: card.id,
            status: "failed",
            output: buildCardObservation(card),
            error: card.error_message || "操作卡片执行失败",
          });
        } else if (card.status === "cancelled") {
          resolutions.push({
            toolCallId: pending.toolCallId,
            cardId: card.id,
            status: "cancelled",
          });
        }
      }

      if (resolutions.length === 0 && activeWaitingBatchIds.length > 0) {
        reply.hijack();
        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        writeSse(reply.raw, "done", {
          waiting: true,
          batchIds: activeWaitingBatchIds,
          content: "",
          steps: [],
          proposals: [],
          usage: { rounds: 0 },
          status: "interrupted",
          threadId,
        });
        reply.raw.end();
        return;
      }

      if (resolutions.length === 0) {
        return reply.code(409).send({
          code: "APPROVAL_PENDING",
          message: "关联的确认卡片尚未执行或取消，请先完成审批后再恢复断点",
        });
      }

      recorder = createFlightRecorder({
        home,
        sessionId,
        kind: "chat",
        userPrompt: `断点恢复继续执行：${latestCp.state.userMessage || threadId}`,
        model: chatRoute.settings.model,
        source: {
          file: "frontend/client/agent-routes.ts",
          fn: "POST /local/agent/sessions/:id/resume",
        },
      });
      turn = turnManager.start(
        {
          sessionId,
          runId: recorder.runId,
          kind: "chat",
          startedAt: new Date().toISOString(),
          isResume: true,
          userContent: "",
          userMentions: [],
        },
        reservation,
      );
      if (!turn) {
        recorder.finish("failed", "当前对话正在生成中");
        return reply.code(409).send({
          code: "TURN_ALREADY_RUNNING",
          message: "当前对话正在生成中，请等待完成或先点击停止",
        });
      }
      resumingThreads.add(threadId);
    } finally {
      reservation.release();
    }

    const activeTurn = turn;
    const controller = activeTurn.controller;
    reply.hijack();
    activeTurn.attach(reply.raw, { includeSnapshot: false });
    const postResumeWakeupBatches: PublicOrchestrationBatch[] = [];

    const streamedSteps: ChatAgentStep[] = [];
    const emit = (event: ChatStreamEvent) => {
      if (event.type === "step_start") {
        streamedSteps.push(event.step);
      } else if (event.type === "step_update" || event.type === "step_done") {
        const idx = streamedSteps.findIndex((item) => item.id === event.step.id);
        if (idx >= 0) streamedSteps[idx] = event.step;
        else streamedSteps.push(event.step);
      }
      activeTurn.emit(event.type, event as unknown as Record<string, unknown>);
    };

    const persistErrorMessage = async (errorMessage: string, steps: ChatAgentStep[] = []) => {
      const finalizedSteps = sanitizeSteps(
        steps.map((step) =>
          step.status === "running"
            ? { ...step, status: "error", summary: step.summary || errorMessage }
            : step,
        ),
      );
      try {
        return await apiJson<ChatMessageDto>(
          apiOrigin,
          `/api/chats/${encodeURIComponent(sessionId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              role: "assistant",
              content_md: "",
              steps: finalizedSteps,
              status: "error",
              error_message: errorMessage,
            }),
          },
        );
      } catch {
        return { ok: false as const, status: 0, body: undefined as ChatMessageDto | undefined };
      }
    };

    void (async () => {
      activeTurn.emit("xray_run", { runId: recorder.runId });
      try {
        if (controller.signal.aborted) {
          const message = "已停止本次断点恢复";
          const savedErr = await persistErrorMessage(message, streamedSteps);
          if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
          recorder.finish("cancelled", message);
          activeTurn.emit("error", { message });
          return;
        }
        const collectedSkillProposals: ChatActionProposal[] = [];
        const liveMcpTools = await buildMcpChatTools(state).catch(() => [] as ChatAgentTool[]);
        const disabledToolsSet = new Set(state.disabledTools ?? []);
        const tools = [
          ...[
            ...createChatAgentTools(apiOrigin, load, {
              app,
              previewReviewNotification,
              home,
              sessionId,
              recorder,
              ...(updateManager ? { updateManager } : {}),
              ...(pipelineWatcher ? { pipelineWatcher } : {}),
              ...(orchestrationManager ? { orchestrationManager } : {}),
              ...(liveMcpTools.length ? { extraDelegateTools: liveMcpTools } : {}),
            }),
            ...buildSkillMetaTools({
              sessionId,
              mentions: [],
              userMessage: latestCp.state.userMessage || "",
              settings: coordinatorRoute.settings,
              signal: controller.signal,
              recorder,
              emitStep: (type, step) => emit({ type, step }),
              emitProposal: (proposal) => emit({ type: "action_card", proposal }),
              collectedProposals: collectedSkillProposals,
            }),
          ].filter((tool) => !disabledToolsSet.has(tool.name)),
          ...liveMcpTools,
        ];

        const resumeInitialState = load();
        const result = await runChatAgentTurn({
          settings: chatRoute.settings,
          system: "",
          history: [],
          userMessage: latestCp.state.userMessage || "",
          hydrateImageById: (attId, detail) =>
            fetchAttachmentByIdAsDataUrl(apiOrigin, attId, detail, undefined, controller.signal),
          tools,
          signal: controller.signal,
          recorder,
          sessionId,
          threadId,
          checkpointer: diskCheckpointer,
          resume: true,
          approvalResolutions: resolutions,
          externalProposalCount: () => collectedSkillProposals.length,
          autoExecuteAction: buildAutoExecuteAction(recorder),
          emit,
        });

        const allSteps = streamedSteps.length > 0 ? streamedSteps : result.steps;
        const allProposals = [...collectedSkillProposals, ...result.proposals];
        const postResumeState = load();
        const persistResumeWithInitial =
          resolveApiOrigin(postResumeState, apiOrigin) !==
            resolveApiOrigin(resumeInitialState, apiOrigin) ||
          isTeamModeEnabled(postResumeState) !== isTeamModeEnabled(resumeInitialState);

        if (result.content.trim() || allSteps.length > 0 || allProposals.length > 0) {
          const savedAssistant = await apiJson<ChatMessageDto & { action_cards?: ActionCardDto[] }>(
            apiOrigin,
            `/api/chats/${encodeURIComponent(sessionId)}/messages`,
            {
              method: "POST",
              body: JSON.stringify({
                role: "assistant",
                content_md: result.content,
                steps: sanitizeSteps(allSteps),
                status: "completed",
                action_cards: sanitizeActionCards(allProposals),
              }),
            },
            persistResumeWithInitial ? resumeInitialState : undefined,
          );
          if (!savedAssistant.ok) {
            throw new AgentApiError(
              extractApiError(
                savedAssistant.body,
                `保存断点恢复回复失败（HTTP ${savedAssistant.status}）`,
              ),
              {
                stage: "persist_resumed_assistant_message",
                method: "POST",
                endpoint: `/api/chats/${encodeURIComponent(sessionId)}/messages`,
                httpStatus: savedAssistant.status,
                responseBody: savedAssistant.body,
                threadId,
              },
            );
          }

          await syncAutonomousReceiptCards(
            allProposals,
            savedAssistant.body?.action_cards,
            persistResumeWithInitial ? resumeInitialState : undefined,
          );

          if (result.status === "interrupted" && result.threadId) {
            bindInterruptedApprovalCards(
              diskCheckpointer,
              result.threadId,
              savedAssistant.body?.id,
              savedAssistant.body?.action_cards,
            );
            if (orchestrationManager && result.pendingApprovals?.length) {
              for (const p of result.pendingApprovals) {
                if (!p.waitingBatchId) continue;
                const b = orchestrationManager.getBatch(p.waitingBatchId);
                if (b && !isOrchestrationBatchActive(b.status)) {
                  postResumeWakeupBatches.push(b);
                }
              }
            }
          }

          if (savedAssistant.body?.id) recorder.bindMessage(savedAssistant.body.id);
          activeTurn.emit("persisted", {
            message: savedAssistant.body,
          });
        }

        rememberUsage(sessionId, result.usage);
        recorder.finish("succeeded");
        activeTurn.emit("done", {
          content: result.content,
          steps: allSteps,
          proposals: allProposals,
          usage: result.usage,
          status: result.status,
          threadId,
          ...(result.checkpointId ? { checkpointId: result.checkpointId } : {}),
          ...(result.resumedFromCheckpointId
            ? { resumedFromCheckpointId: result.resumedFromCheckpointId }
            : {}),
        });
      } catch (failure) {
        const message = controller.signal.aborted
          ? "已停止本次断点恢复"
          : failure instanceof Error
            ? failure.message
            : "断点恢复执行失败";
        const savedErr = await persistErrorMessage(message, streamedSteps);
        if (savedErr.ok && savedErr.body?.id) recorder.bindMessage(savedErr.body.id);
        recorder.finish(
          controller.signal.aborted ? "cancelled" : "failed",
          message,
          controller.signal.aborted ? undefined : buildFailureDiagnostic(failure),
        );
        activeTurn.emit("error", { message });
      } finally {
        resumingThreads.delete(threadId);
        activeTurn.finish();
        for (const completedBatch of postResumeWakeupBatches) {
          scheduleWakeupForCompletedBatch(completedBatch);
        }
      }
    })().catch(() => {
      resumingThreads.delete(threadId);
      activeTurn.finish();
    });
  });

  app.post("/local/agent/actions/:cardId/cancel", async (request, reply) => {
    const cardId = (request.params as { cardId: string }).cardId;
    if (executingCards.has(cardId)) {
      return reply.code(409).send({
        code: "ACTION_CARD_EXECUTING",
        message: "该操作卡片正在执行中，无法取消",
      });
    }
    const res = await apiJson<ActionCardDto>(
      apiOrigin,
      `/api/chats/actions/${encodeURIComponent(cardId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ status: "cancelled", error_message: "" }),
      },
    );
    return reply.code(res.status).send(res.body);
  });

  app.post("/local/agent/actions/:cardId/execute", async (request, reply) => {
    const cardId = (request.params as { cardId: string }).cardId;
    const body = (request.body ?? {}) as ActionExecuteRequestBody;

    if (executingCards.has(cardId)) {
      return reply.code(409).send({
        code: "ACTION_CARD_EXECUTING",
        message: "该操作卡片正在执行中，请勿重复提交",
      });
    }

    const cardRes = await apiJson<ActionCardDto & { message?: string }>(
      apiOrigin,
      `/api/chats/actions/${encodeURIComponent(cardId)}`,
    );
    if (!cardRes.ok) return reply.code(cardRes.status).send(cardRes.body);
    const card = cardRes.body;
    if (card.status === "succeeded") return card;
    if (card.status === "cancelled") {
      return reply.code(409).send({
        code: "ACTION_CARD_CANCELLED",
        message: "该操作卡片已取消，无法执行",
      });
    }
    if (card.status === "executing") {
      return reply.code(409).send({
        code: "ACTION_CARD_EXECUTING",
        message: "该操作卡片正在执行中，请勿重复提交",
      });
    }

    executingCards.add(cardId);
    const initialState = load();
    try {
      const persistCard = async (patch: Record<string, unknown>) => {
        const sanitizedTitle =
          typeof patch.title === "string"
            ? { ...patch, title: clampText(patch.title, 200) }
            : patch;
        const sanitized =
          sanitizedTitle.payload && typeof sanitizedTitle.payload === "object"
            ? {
                ...sanitizedTitle,
                payload: sanitizeActionCardPayloadForPersist(
                  card.intent,
                  sanitizedTitle.payload as Record<string, unknown>,
                ),
              }
            : sanitizedTitle;
        const updated = await apiJson<ActionCardDto>(
          apiOrigin,
          `/api/chats/actions/${encodeURIComponent(cardId)}`,
          {
            method: "PATCH",
            body: JSON.stringify(sanitized),
          },
          card.intent === "configure_user" || card.intent === "system_control"
            ? initialState
            : undefined,
        );
        if (!updated.ok) {
          throw new Error(
            extractApiError(updated.body, `保存操作卡片状态失败（HTTP ${updated.status}）`),
          );
        }
        return updated.body;
      };

      const actionRecorder = createFlightRecorder({
        home,
        sessionId: card.session_id || "",
        messageId: card.message_id || undefined,
        actionCardId: card.id,
        kind: "action",
        userPrompt: `执行确认卡片：${card.title}`,
        model: "deterministic-action-executor",
        source: {
          file: "frontend/client/agent-routes.ts",
          fn: "POST /local/agent/actions/:cardId/execute",
        },
      });
      let delegateToolMap: Map<string, ChatAgentTool> | null = null;
      if (card.intent === "task_plan") {
        const liveMcpTools = await buildMcpChatTools(initialState).catch(
          () => [] as ChatAgentTool[],
        );
        const allPlanTools = [
          ...createChatAgentTools(apiOrigin, load, {
            app,
            previewReviewNotification,
            home,
            sessionId: card.session_id || "",
            recorder: actionRecorder,
            ...(updateManager ? { updateManager } : {}),
            ...(pipelineWatcher ? { pipelineWatcher } : {}),
            ...(orchestrationManager ? { orchestrationManager } : {}),
            ...(liveMcpTools.length ? { extraDelegateTools: liveMcpTools } : {}),
          }),
          ...liveMcpTools,
        ];
        delegateToolMap = new Map(allPlanTools.map((tool) => [tool.name, tool]));
      }

      const execCtx = {
        app,
        apiOrigin,
        home,
        load,
        recorder: actionRecorder,
        ...(updateManager ? { updateManager } : {}),
        ...(pipelineWatcher ? { pipelineWatcher } : {}),
        ...(delegateToolMap
          ? { resolveDelegateTool: (toolName: string) => delegateToolMap!.get(toolName) }
          : {}),
      };

      const sanitizedRequestBody =
        body.payload && typeof body.payload === "object"
          ? {
              ...body,
              payload: sanitizeActionCardPayloadForPersist(card.intent, body.payload),
            }
          : body;
      actionRecorder.emit({
        agentId: card.intent === "task_plan" ? "action:task_plan" : `action:${card.intent}`,
        kind: "action_execution",
        title: `用户点击确认执行：${card.title}（${card.intent}）`,
        source: {
          file: "frontend/client/agent-routes.ts",
          fn: "POST /local/agent/actions/:cardId/execute",
        },
        data: {
          phase: "card_start",
          cardId: card.id,
          intent: card.intent,
          initialStatus: card.status,
          requestBody: sanitizedRequestBody,
          cardPayload: sanitizeActionCardPayloadForPersist(card.intent, card.payload || {}),
          cardPreview: card.preview,
        },
      });

      if (card.intent === "task_plan") {
        try {
          const finalCard = await executeTaskPlan(execCtx, card, body, persistCard);
          actionRecorder.emit({
            agentId: "action:task_plan",
            kind: "action_execution",
            title: `任务执行计划本轮结束（状态：${finalCard.status}）`,
            source: {
              file: "frontend/client/agent-routes.ts",
              fn: "POST /local/agent/actions/:cardId/execute",
            },
            data: {
              phase: "card_done",
              cardId: card.id,
              status: finalCard.status,
              result: finalCard.result,
              error_message: finalCard.error_message,
            },
          });
          actionRecorder.finish(
            finalCard.status === "failed" ? "failed" : "succeeded",
            finalCard.error_message || undefined,
          );
          return finalCard;
        } catch (failure) {
          const message = failure instanceof Error ? failure.message : "任务计划执行失败";
          actionRecorder.finish("failed", message, buildFailureDiagnostic(failure));
          try {
            return await persistCard({ status: "failed", error_message: message });
          } catch {
            throw failure;
          }
        }
      }

      const payload = { ...(card.payload || {}), ...(body.payload || {}) };
      const persistablePayload = sanitizeActionCardPayloadForPersist(card.intent, payload);
      await persistCard({ status: "executing", payload: persistablePayload, error_message: "" });

      const singleStarted = Date.now();
      try {
        if (!isSingleActionIntent(card.intent)) {
          throw new Error(`不支持的意图动作：${card.intent}`);
        }
        const outcome = await executeSingleAction(execCtx, {
          cardId: card.id,
          intent: card.intent,
          title: card.title,
          payload,
          preview: card.preview || {},
          previousResult: card.result || {},
          retryMaterialize: body.retryMaterialize,
          retryClone: body.retryClone,
          retryDeleteDefinition: body.retryDeleteDefinition,
          retryApply: body.retryApply,
        });
        const durationMs = Math.max(1, Date.now() - singleStarted);
        if (outcome.status === "pending") {
          actionRecorder.emit({
            agentId: `action:${card.intent}`,
            durationMs,
            kind: "guardrail_event",
            title: `单步动作 ${card.intent} 触发二次确认（脏检查或 409 预览刷新）`,
            source: {
              file: "frontend/client/agent-action-executor.ts",
              fn: "executeSingleAction",
            },
            data: {
              rule: "P-10_hitl_action_pause_or_dirty_check",
              cardId: card.id,
              intent: card.intent,
              outcome,
            },
          });
        } else if (outcome.status === "partial_failed") {
          actionRecorder.emit({
            agentId: `action:${card.intent}`,
            durationMs,
            kind: "guardrail_event",
            title: `两阶段动作 ${card.intent} 进入 partial_failed，保留阶段一产物可单点重试`,
            source: {
              file: "frontend/client/agent-action-executor.ts",
              fn: "executeSingleAction",
            },
            data: {
              rule: "P-11_two_phase_partial_failed",
              cardId: card.id,
              intent: card.intent,
              outcome,
            },
          });
        }
        actionRecorder.emit({
          agentId: `action:${card.intent}`,
          durationMs,
          kind: "action_execution",
          title: `单步动作执行结束（${card.intent} → ${outcome.status}）`,
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
          data: {
            phase: "card_done",
            cardId: card.id,
            intent: card.intent,
            status: outcome.status,
            payload: sanitizeActionCardPayloadForPersist(card.intent, outcome.payload ?? payload),
            preview: outcome.preview,
            result: outcome.result,
            error_message: outcome.error_message,
          },
        });
        const persisted = await persistCard({
          status: outcome.status,
          ...(outcome.title ? { title: outcome.title } : {}),
          ...(outcome.payload ? { payload: outcome.payload } : {}),
          ...(outcome.preview ? { preview: outcome.preview } : {}),
          ...(outcome.result ? { result: outcome.result } : {}),
          error_message: outcome.error_message,
        });
        actionRecorder.finish(
          outcome.status === "failed" ? "failed" : "succeeded",
          outcome.error_message || undefined,
        );
        return persisted;
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "动作执行失败";
        actionRecorder.emit({
          agentId: `action:${card.intent}`,
          durationMs: Math.max(1, Date.now() - singleStarted),
          kind: "action_execution",
          title: `单步动作执行异常：${card.intent}`,
          source: {
            file: "frontend/client/agent-action-executor.ts",
            fn: "executeSingleAction",
          },
          data: { phase: "card_error", cardId: card.id, intent: card.intent, error: message },
        });
        actionRecorder.finish("failed", message, buildFailureDiagnostic(failure));
        return await persistCard({ status: "failed", error_message: message });
      }
    } finally {
      executingCards.delete(cardId);
    }
  });

  const requirementPredevJobs = new Map<string, string>();

  app.get("/local/requirements/:id/predev-analysis/job", async (request) => {
    const requirementId = (request.params as { id: string }).id.trim();
    const jobId = requirementPredevJobs.get(requirementId);
    const job = jobId ? getSkillJob(jobId) : null;
    return { job };
  });

  app.post("/local/requirements/:id/predev-analysis", async (request, reply) => {
    const requirementId = (request.params as { id: string }).id.trim();
    const body = (request.body ?? {}) as {
      repositories?: string[];
      extraQuestion?: string;
    };
    if (!requirementId) {
      return reply.code(400).send({ code: "INVALID_REQUIREMENT", message: "缺少需求 ID" });
    }
    if (isSkillDisabled("impact-analysis", home)) {
      return reply.code(400).send({
        code: "SKILL_DISABLED",
        message: "Skill「/impact-analysis」已在设置中停用，请先前往设置页开启",
      });
    }

    const existingJobId = requirementPredevJobs.get(requirementId);
    const existingJob = existingJobId ? getSkillJob(existingJobId) : null;
    if (existingJob && (existingJob.state === "queued" || existingJob.state === "running")) {
      return { jobId: existingJob.id, alreadyRunning: true, job: existingJob };
    }

    const resolveRole = createRoleSettingsResolver(load);
    const coordinatorRoute = resolveRole("coordinator");
    if (
      !coordinatorRoute.settings.baseUrl ||
      !coordinatorRoute.settings.model ||
      !coordinatorRoute.settings.apiKey
    ) {
      return reply.code(400).send({
        code: "AI_NOT_CONFIGURED",
        message: "请先在设置页配置本机 AI 模型与 API 密钥，再运行前置研发分析",
      });
    }

    const reqRes = await clientBackendFetch(
      apiOrigin,
      `/api/requirements/${encodeURIComponent(requirementId)}`,
    ).catch(() => null);
    if (!reqRes?.ok) {
      return reply.code(404).send({
        code: "REQUIREMENT_NOT_FOUND",
        message: "未找到目标需求，无法启动前置分析",
      });
    }
    const reqDto = (await reqRes.json()) as {
      id: string;
      key: string;
      title: string;
      cancelled_at?: string | null;
    };
    if (reqDto.cancelled_at) {
      return reply.code(409).send({
        code: "REQUIREMENT_CANCELLED",
        message: "已取消的需求不支持运行前置分析",
      });
    }

    const extraQuestion = typeof body.extraQuestion === "string" ? body.extraQuestion.trim() : "";
    const repositories = Array.isArray(body.repositories)
      ? body.repositories.map((item) => String(item || "").trim()).filter(Boolean)
      : [];

    const recorder = createFlightRecorder({
      home,
      sessionId: `predev:${reqDto.id}`,
      kind: "skill",
      skillId: "impact-analysis",
      userPrompt: extraQuestion
        ? `/impact-analysis ${reqDto.key} ${extraQuestion}`
        : `/impact-analysis ${reqDto.key} ${reqDto.title}`,
      model: coordinatorRoute.settings.model,
      source: {
        file: "frontend/client/agent-routes.ts",
        fn: "POST /local/requirements/:id/predev-analysis",
      },
    });

    const { job, promise } = startSkillChatJob({
      skillId: "impact-analysis",
      invocation: {
        home,
        apiOrigin,
        loadState: load,
        settings: coordinatorRoute.settings,
        resolveSettingsForRole: resolveRole,
        userMessage: extraQuestion
          ? `/impact-analysis ${reqDto.key} ${extraQuestion}`
          : `/impact-analysis ${reqDto.key}`,
        mentions: [
          {
            type: "requirement",
            id: reqDto.id,
            label: `${reqDto.key} ${reqDto.title}`,
          },
        ],
        params: {
          requirement_id: reqDto.id,
          ...(repositories.length ? { repositories } : {}),
        },
        recorder,
      },
      onFinished: (finishedJob) => {
        recorder.finish(
          finishedJob.state === "succeeded" ? "succeeded" : "failed",
          finishedJob.error || undefined,
        );
      },
    });

    requirementPredevJobs.set(requirementId, job.id);
    // Keep detached promise rejection handled so background failure never crashes client process
    void promise.catch(() => {});

    return { jobId: job.id, alreadyRunning: false, job };
  });
}
