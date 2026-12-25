/**
 * 主/子 Agent 血缘编排调度器（OrchestrationManager）。
 * 特性：
 * - DAG 任务依赖拓扑校验 + 上游产出简报自动接力下游；
 * - 跨仓天然并行（受全局并发上限保护）+ 同仓写锁串行排队（`plan` 只读不抢锁）；
 * - 本机回环“对讲机”回调（`report_plan` / `ask_supervisor` / `worker_done`）+ 不支持工具零报错降级；
 * - 可选自动验收打回闭环（受 `maxRetries` 上限保护）；
 * - 预留 `isolationMode: "workspace" | "child_worktree"` 与 `executionCwd` 扩展位。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  captureWorkspaceGitBaseline,
  resolveAcceptanceRepoTargets,
  type AcceptanceRepoTarget,
  type ManagedCliAcceptanceReport,
} from "../tools/cli-acceptance.ts";
import {
  isManagedCliTool,
  isTier1CliTool,
  normalizePermissionMode,
  type ManagedCliPermissionMode,
  type ManagedCliRunRecord,
  type ManagedCliRunner,
  type ManagedCliTool,
} from "../tools/managed-cli.ts";
import { safeSlugFilename, writeWorkspaceCwmFile } from "../workspace-artifacts/storage.ts";
import type { WorkerSessionManager } from "../worker-agents/runtime.ts";
import {
  isWorkerAgentId,
  workerAgentIdToLegacyCliTool,
  type ManagedWorkerSessionRecord,
  type WorkerAgentId,
  type WorkerAgentOverrides,
  type WorkerPermissionDecision,
  type WorkerPermissionPrompt,
  type WorkerPlanEntry,
  type WorkerTurnResult,
} from "../worker-agents/types.ts";
import {
  verifyCallbackToken,
  writeTempMcpConfigFile,
  type OrchestrationCallbackHandlers,
} from "./callback-mcp.ts";
import {
  healStaleBatchOnLoad,
  loadAllDiskBatches,
  loadBatchRecord,
  saveBatchRecord,
} from "./store.ts";
import {
  sanitizeBatchForPublic,
  type AutoReviewPolicy,
  type OrchestrationBatchRecord,
  type OrchestrationStreamEvent,
  type PublicOrchestrationBatch,
  type WorkerDecisionRequest,
  type WorkerDispatchRecord,
  type WorkerIsolationMode,
  type WorkerReportedPlan,
  type WorkerReviewRecord,
  type WorkerTargetScope,
} from "./types.ts";

const DEFAULT_MAX_CONCURRENT_WORKERS = 3;
const DEFAULT_DECISION_TIMEOUT_MS = 10 * 60 * 1000;

export type CreateOrchestrationWorkerInput = {
  taskKey?: string;
  role?: string;
  title: string;
  prompt: string;
  repositoryId?: string;
  repositoryAlias?: string;
  targetScope?: WorkerTargetScope;
  isolationMode?: WorkerIsolationMode;
  executionCwd: string;
  tool?: ManagedCliTool;
  agentId?: WorkerAgentId;
  permissionMode?: ManagedCliPermissionMode;
  dependsOn?: string[];
  configuredCommand?: string;
  maxRetries?: number;
};

export type CreateOrchestrationBatchInput = {
  workspaceId: string;
  workspaceSlug?: string;
  workspaceDirectory: string;
  parentSessionId?: string;
  parentCardId?: string;
  title: string;
  goal?: string;
  autoReviewPolicy?: Partial<AutoReviewPolicy>;
  repoTargets: AcceptanceRepoTarget[];
  acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
  baseHandoffMarkdown?: string;
  workers: CreateOrchestrationWorkerInput[];
};

export type WorkerReviewEvaluatorInput = {
  batch: PublicOrchestrationBatch;
  worker: WorkerDispatchRecord;
  run: Pick<ManagedCliRunRecord, "finalSummary" | "output" | "acceptance">;
  acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
};

export type WorkerReviewEvaluatorResult = {
  verdict: "approved" | "changes_requested";
  feedback: string;
  missingItems?: string[];
};

export type OrchestrationManagerOptions = {
  home: string;
  cliRunner: ManagedCliRunner;
  workerSessionManager?: WorkerSessionManager;
  getWorkerAgentOverrides?: () => WorkerAgentOverrides;
  getLoopbackOrigin?: () => string;
  getConfiguredCommand?: (tool: ManagedCliTool) => string;
  reviewWorker?: (input: WorkerReviewEvaluatorInput) => Promise<WorkerReviewEvaluatorResult | null>;
  maxConcurrentWorkers?: number;
  decisionTimeoutMs?: number;
};

type BatchRuntimeMeta = {
  workspaceDirectory: string;
  repoTargets: AcceptanceRepoTarget[];
  mountedRepoDirs: string[];
  acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
  baseHandoffMarkdown?: string;
  configuredCommands: Map<string, string>;
};

type PendingDecisionHandle = {
  decisionId: string;
  batchId: string;
  dispatchId: string;
  resolve: (result: {
    decisionId: string;
    status: string;
    answer?: string;
    answeredBy?: string;
  }) => void;
  timer: NodeJS.Timeout;
};

function normalizeLockKey(dir: string): string {
  let resolved = path.resolve(dir);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // fallback to resolved path
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateWorkerDag(workers: Array<{ taskKey: string; dependsOn: string[] }>): void {
  const keySet = new Set<string>();
  for (const w of workers) {
    if (!w.taskKey) throw new Error("子任务缺少标识 taskKey");
    if (keySet.has(w.taskKey)) throw new Error(`子任务标识重复：${w.taskKey}`);
    keySet.add(w.taskKey);
  }
  const byKey = new Map(workers.map((w) => [w.taskKey, w]));
  const state = new Map<string, 0 | 1 | 2>();

  const dfs = (key: string, trail: string[]) => {
    const cur = state.get(key) ?? 0;
    if (cur === 2) return;
    if (cur === 1) {
      throw new Error(`子任务依赖存在循环：${[...trail, key].join(" -> ")}`);
    }
    state.set(key, 1);
    const node = byKey.get(key);
    for (const dep of node?.dependsOn ?? []) {
      if (!keySet.has(dep)) {
        throw new Error(`子任务 ${key} 依赖的前置任务「${dep}」不存在`);
      }
      dfs(dep, [...trail, key]);
    }
    state.set(key, 2);
  };

  for (const w of workers) dfs(w.taskKey, []);
}

export class OrchestrationManager {
  private readonly home: string;
  private readonly cliRunner: ManagedCliRunner;
  private readonly workerSessionManager?: WorkerSessionManager;
  private readonly getWorkerAgentOverrides?: () => WorkerAgentOverrides;
  private readonly getLoopbackOrigin?: () => string;
  private readonly getConfiguredCommand?: (tool: ManagedCliTool) => string;
  private readonly reviewWorker?: OrchestrationManagerOptions["reviewWorker"];
  private readonly maxConcurrentWorkers: number;
  private readonly decisionTimeoutMs: number;

  private readonly liveBatches = new Map<string, OrchestrationBatchRecord>();
  private readonly batchMeta = new Map<string, BatchRuntimeMeta>();
  private readonly dispatchToBatch = new Map<string, string>();
  private readonly repoWriteLocks = new Map<
    string,
    { batchId: string; dispatchId: string; title: string }
  >();
  private readonly workerHeldLocks = new Map<string, string[]>();
  private readonly runningDispatches = new Set<string>();
  private readonly pendingDecisions = new Map<string, PendingDecisionHandle>();
  private readonly listeners = new Map<string, Set<(event: OrchestrationStreamEvent) => void>>();
  private readonly globalListeners = new Set<
    (event: OrchestrationStreamEvent & { batchId: string }) => void
  >();
  private readonly unsubscribeRunner: () => void;

  constructor(options: OrchestrationManagerOptions) {
    this.home = options.home;
    this.cliRunner = options.cliRunner;
    this.workerSessionManager = options.workerSessionManager;
    this.getWorkerAgentOverrides = options.getWorkerAgentOverrides;
    this.getLoopbackOrigin = options.getLoopbackOrigin;
    this.getConfiguredCommand = options.getConfiguredCommand;
    this.reviewWorker = options.reviewWorker;
    this.maxConcurrentWorkers = Math.max(
      1,
      options.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS,
    );
    this.decisionTimeoutMs = Math.max(
      500,
      options.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS,
    );
    this.unsubscribeRunner = this.cliRunner.onRunFinished((run) => {
      void this.handleCliRunFinished(run);
    });
  }

  dispose(): void {
    this.unsubscribeRunner();
    this.globalListeners.clear();
    this.cancelAll();
  }

  /** 订阅全局所有编排批次的生命周期事件（用于主对话 Supervisor 事件驱动自动唤醒与 Decision Gate 推送）。 */
  subscribeGlobal(
    listener: (event: OrchestrationStreamEvent & { batchId: string }) => void,
  ): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  private emit(batchId: string, event: OrchestrationStreamEvent): void {
    const subs = this.listeners.get(batchId);
    if (subs) {
      for (const fn of [...subs]) {
        try {
          fn(event);
        } catch {
          // isolate subscriber errors
        }
      }
    }
    if (this.globalListeners.size > 0) {
      const globalEvent = { ...event, batchId };
      for (const fn of [...this.globalListeners]) {
        try {
          fn(globalEvent);
        } catch {
          // isolate global subscriber errors
        }
      }
    }
  }

  private persistAndBroadcast(batch: OrchestrationBatchRecord): void {
    batch.updatedAt = new Date().toISOString();
    this.recomputeBatchStatus(batch);
    saveBatchRecord(this.home, batch);
    const pub = sanitizeBatchForPublic(batch);
    this.emit(batch.batchId, { type: "batch_updated", batch: pub });
    if (
      batch.status === "completed" ||
      batch.status === "partial_failed" ||
      batch.status === "cancelled"
    ) {
      batch.finishedAt = batch.finishedAt || batch.updatedAt;
      saveBatchRecord(this.home, batch);
      const finalPub = sanitizeBatchForPublic(batch);
      this.emit(batch.batchId, { type: "done", batch: finalPub });
      this.liveBatches.delete(batch.batchId);
    }
  }

  private recomputeBatchStatus(batch: OrchestrationBatchRecord): void {
    if (batch.decisions.some((d) => d.status === "pending")) {
      batch.status = "waiting_decision";
      return;
    }
    if (batch.workers.some((w) => w.status === "reviewing")) {
      batch.status = "reviewing";
      return;
    }
    if (
      batch.workers.some(
        (w) =>
          w.status === "queued" ||
          w.status === "waiting_lock" ||
          w.status === "running" ||
          w.status === "retrying" ||
          w.status === "waiting_decision",
      )
    ) {
      batch.status = "running";
      return;
    }
    if (batch.workers.length > 0 && batch.workers.every((w) => w.status === "succeeded")) {
      batch.status = "completed";
      return;
    }
    if (batch.workers.length > 0 && batch.workers.every((w) => w.status === "cancelled")) {
      batch.status = "cancelled";
      return;
    }
    batch.status = "partial_failed";
  }

  private lockKeysForWorker(worker: WorkerDispatchRecord, meta?: BatchRuntimeMeta): string[] {
    if (worker.permissionMode === "plan") return [];
    if (worker.targetScope === "repository") {
      return [normalizeLockKey(worker.executionCwd)];
    }
    const repoDirs = meta?.mountedRepoDirs ?? [];
    if (repoDirs.length > 0) {
      return [...new Set(repoDirs.map((dir) => normalizeLockKey(dir)))];
    }
    return [normalizeLockKey(worker.executionCwd)];
  }

  private tryAcquireLocks(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    meta?: BatchRuntimeMeta,
  ): { ok: true } | { ok: false; holderTitle: string } {
    const keys = this.lockKeysForWorker(worker, meta);
    for (const key of keys) {
      const holder = this.repoWriteLocks.get(key);
      if (holder && holder.dispatchId !== worker.dispatchId) {
        return { ok: false, holderTitle: holder.title };
      }
    }
    for (const key of keys) {
      this.repoWriteLocks.set(key, {
        batchId: batch.batchId,
        dispatchId: worker.dispatchId,
        title: worker.title,
      });
    }
    if (keys.length > 0) {
      this.workerHeldLocks.set(worker.dispatchId, keys);
    }
    return { ok: true };
  }

  private releaseLocks(dispatchId: string): void {
    const held = this.workerHeldLocks.get(dispatchId);
    if (!held) return;
    for (const key of held) {
      const current = this.repoWriteLocks.get(key);
      if (current?.dispatchId === dispatchId) {
        this.repoWriteLocks.delete(key);
      }
    }
    this.workerHeldLocks.delete(dispatchId);
  }

  private cancelPendingDecisionsForWorker(
    dispatchId: string,
    batch: OrchestrationBatchRecord,
  ): void {
    const now = new Date().toISOString();
    for (const decision of batch.decisions) {
      if (decision.dispatchId === dispatchId && decision.status === "pending") {
        decision.status = "cancelled";
        decision.answeredAt = now;
        const handle = this.pendingDecisions.get(decision.decisionId);
        if (handle) {
          clearTimeout(handle.timer);
          this.pendingDecisions.delete(decision.decisionId);
          handle.resolve({ decisionId: decision.decisionId, status: "cancelled" });
        }
      }
    }
  }

  private buildWorkerBrief(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    meta: BatchRuntimeMeta,
    callbackOrigin: string,
  ): { absPath: string; relPath: string } {
    const upstreamWorkers = worker.dependsOn
      .map((depKey) => batch.workers.find((w) => w.taskKey === depKey))
      .filter((w): w is WorkerDispatchRecord => Boolean(w));

    const lines: string[] = [
      `# 子 Agent 任务简报：${worker.title}`,
      "",
      `- **编排批次**：\`${batch.batchId}\`（${batch.title}）`,
      `- **子任务角色**：${worker.role}（\`${worker.taskKey}\`）`,
      `- **执行范围**：${worker.repositoryAlias ? `仓库 \`${worker.repositoryAlias}\`` : "Workspace 全量"}（目录 \`${worker.executionCwd}\`）`,
      `- **权限档位**：\`${worker.permissionMode}\` · 第 ${worker.attempt} 轮`,
      "",
      "## 本子任务目标与指令",
      "",
      worker.prompt.trim(),
      "",
    ];

    if (batch.goal.trim()) {
      lines.push("## 所属批次总体目标", "", batch.goal.trim(), "");
    }

    if (upstreamWorkers.length > 0) {
      lines.push("## 上游前置子任务产出摘要", "");
      for (const up of upstreamWorkers) {
        lines.push(`### [${up.taskKey}] ${up.title}（${up.role} · ${up.tool}）`, "");
        if (up.workerSummary?.summary) {
          lines.push(up.workerSummary.summary, "");
        }
        if (up.reportedPlans.length > 0) {
          lines.push(
            `- **上游方案文档**：${up.reportedPlans.map((p) => `\`${p.relPath}\``).join("、")}`,
          );
        }
        const latestRunId = up.cliRunIds[up.cliRunIds.length - 1];
        const latestRun = latestRunId ? this.cliRunner.getRun(this.home, latestRunId) : null;
        if (latestRun?.acceptance?.hasChanges) {
          const files = latestRun.acceptance.repos.flatMap((r) =>
            r.files.map((f) => `${r.alias}:${f.path} (${f.status})`),
          );
          if (files.length > 0) {
            lines.push(
              `- **上游改动文件**：${files
                .slice(0, 15)
                .map((f) => `\`${f}\``)
                .join("、")}`,
            );
          }
        } else if (!up.workerSummary?.summary && latestRun?.finalSummary) {
          lines.push(latestRun.finalSummary.slice(0, 1200), "");
        }
        lines.push("");
      }
    }

    if (callbackOrigin) {
      lines.push(
        "## 本机主控协作协议（CWM 对讲机）",
        "",
        "- 如已挂载 `cwm_supervisor` MCP 工具：",
        "  1. 编码前可调用 `cwm_report_plan` 实时把方案推送到 Workspace 产出页；",
        "  2. 遇到需求歧义或需拍板决策时调用 `cwm_ask_supervisor` 等待主控/开发者答复；",
        "  3. 完工自测后调用 `cwm_worker_done` 提交结构化交卷摘要与验证命令结果。",
        "- 如当前 CLI 未挂载 MCP，可忽略上述工具并直接在最终回复中清晰给出方案、改动与验证结论。",
        "",
      );
    }

    if (meta.baseHandoffMarkdown?.trim()) {
      lines.push(
        "---",
        "",
        "## Workspace 研发上下文（参考）",
        "",
        meta.baseHandoffMarkdown.trim().slice(0, 8000),
        "",
      );
    }

    return writeWorkspaceCwmFile(
      meta.workspaceDirectory,
      meta.mountedRepoDirs,
      `dispatches/${safeSlugFilename(worker.dispatchId, "worker")}-brief.md`,
      lines.join("\n"),
    );
  }

  /** 创建并立即调度一批多仓/多角色子 Agent 编排任务。 */
  async createAndStartBatch(
    input: CreateOrchestrationBatchInput,
  ): Promise<PublicOrchestrationBatch> {
    if (!input.workspaceId?.trim()) throw new Error("缺少目标 Workspace ID");
    if (!input.workspaceDirectory || !fs.existsSync(input.workspaceDirectory)) {
      throw new Error("Workspace 本机目录不存在，请先挂载到本机后再发起编排");
    }
    if (!Array.isArray(input.workers) || input.workers.length === 0) {
      throw new Error("编排批次至少需要包含 1 个子 Agent 任务");
    }
    if (input.workers.length > 10) {
      throw new Error("单个编排批次最多支持 10 个子 Agent 任务");
    }

    const batchId = `orch-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const autoReviewEnabled = Boolean(input.autoReviewPolicy?.enabled);
    const defaultMaxRetries = autoReviewEnabled
      ? Math.min(3, Math.max(0, Math.round(input.autoReviewPolicy?.maxRetriesPerWorker ?? 1)))
      : 0;

    const configuredCommands = new Map<string, string>();
    const workers: WorkerDispatchRecord[] = input.workers.map((raw, idx) => {
      const explicitAgentId = isWorkerAgentId(raw.agentId) ? raw.agentId : undefined;
      const tool: ManagedCliTool =
        raw.tool && isManagedCliTool(raw.tool)
          ? raw.tool
          : explicitAgentId
            ? workerAgentIdToLegacyCliTool(explicitAgentId)
            : (() => {
                throw new Error(`子任务 ${idx + 1} 不支持的 CLI 工具：${String(raw.tool)}`);
              })();
      const prompt = String(raw.prompt || "").trim();
      if (!prompt) throw new Error(`子任务 ${idx + 1} 缺少任务指令`);
      const cwd = path.resolve(raw.executionCwd || input.workspaceDirectory);
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        throw new Error(`子任务 ${idx + 1} 执行目录不存在：${cwd}`);
      }
      const taskKey = String(raw.taskKey || `w${idx + 1}`).trim() || `w${idx + 1}`;
      const dispatchId = `dsp-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
      const permissionMode = normalizePermissionMode(raw.permissionMode ?? "edit");
      const targetScope: WorkerTargetScope =
        raw.targetScope ?? (raw.repositoryId || raw.repositoryAlias ? "repository" : "workspace");
      if (raw.configuredCommand) {
        configuredCommands.set(dispatchId, raw.configuredCommand);
      }
      return {
        dispatchId,
        batchId,
        workspaceId: input.workspaceId,
        ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
        taskKey,
        role:
          String(raw.role || "").trim() ||
          (raw.repositoryAlias ? `${raw.repositoryAlias} 开发` : "子 Agent"),
        title: String(raw.title || "").trim() || prompt.slice(0, 72),
        prompt,
        ...(raw.repositoryId ? { repositoryId: raw.repositoryId } : {}),
        ...(raw.repositoryAlias ? { repositoryAlias: raw.repositoryAlias } : {}),
        targetScope,
        isolationMode: raw.isolationMode === "child_worktree" ? "child_worktree" : "workspace",
        executionCwd: cwd,
        tool,
        ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
        permissionMode,
        dependsOn: [...new Set((raw.dependsOn ?? []).map((d) => String(d).trim()).filter(Boolean))],
        status: "queued",
        attempt: 1,
        maxRetries:
          typeof raw.maxRetries === "number"
            ? Math.min(3, Math.max(0, Math.round(raw.maxRetries)))
            : defaultMaxRetries,
        cliRunIds: [],
        reportedPlans: [],
        reviewHistory: [],
        updatedAt: now,
        callbackToken: crypto.randomBytes(24).toString("hex"),
      };
    });

    validateWorkerDag(workers);

    const batch: OrchestrationBatchRecord = {
      batchId,
      workspaceId: input.workspaceId,
      ...(input.workspaceSlug ? { workspaceSlug: input.workspaceSlug } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.parentCardId ? { parentCardId: input.parentCardId } : {}),
      title: String(input.title || "").trim() || `多 Agent 编排（${workers.length} 项）`,
      goal: String(input.goal || "").trim(),
      status: "running",
      autoReviewPolicy: {
        enabled: autoReviewEnabled,
        maxRetriesPerWorker: defaultMaxRetries,
      },
      workers,
      decisions: [],
      createdAt: now,
      updatedAt: now,
    };

    const meta: BatchRuntimeMeta = {
      workspaceDirectory: path.resolve(input.workspaceDirectory),
      repoTargets: input.repoTargets,
      mountedRepoDirs: input.repoTargets.map((r) => path.resolve(r.folderPath)).filter(Boolean),
      acceptanceRequirement: input.acceptanceRequirement,
      baseHandoffMarkdown: input.baseHandoffMarkdown,
      configuredCommands,
    };

    this.liveBatches.set(batchId, batch);
    this.batchMeta.set(batchId, meta);
    for (const w of workers) {
      this.dispatchToBatch.set(w.dispatchId, batchId);
    }

    this.persistAndBroadcast(batch);
    await this.tickAllActiveBatches();
    return sanitizeBatchForPublic(batch);
  }

  private async tickAllActiveBatches(): Promise<void> {
    for (const batch of [...this.liveBatches.values()]) {
      await this.tickBatch(batch);
    }
  }

  private async tickBatch(batch: OrchestrationBatchRecord): Promise<void> {
    const meta = this.batchMeta.get(batch.batchId);
    if (!meta) return;

    let changed = false;
    const byKey = new Map(batch.workers.map((w) => [w.taskKey, w]));

    for (const worker of batch.workers) {
      if (worker.status !== "queued" && worker.status !== "waiting_lock") continue;

      // Check DAG dependencies
      const failedDep = worker.dependsOn
        .map((k) => byKey.get(k))
        .find((dep) => dep && (dep.status === "failed" || dep.status === "cancelled"));
      if (failedDep) {
        worker.status = "cancelled";
        worker.error = `前置任务「${failedDep.title}」未成功，已自动跳过`;
        worker.finishedAt = new Date().toISOString();
        worker.updatedAt = worker.finishedAt;
        changed = true;
        continue;
      }

      const depsReady = worker.dependsOn.every((k) => byKey.get(k)?.status === "succeeded");
      if (!depsReady) continue;

      if (this.runningDispatches.size >= this.maxConcurrentWorkers) {
        continue;
      }

      const lockRes = this.tryAcquireLocks(batch, worker, meta);
      if (!lockRes.ok) {
        if (
          worker.status !== "waiting_lock" ||
          worker.lockReason !== `等待「${lockRes.holderTitle}」释放同仓写锁`
        ) {
          worker.status = "waiting_lock";
          worker.lockReason = `等待「${lockRes.holderTitle}」释放同仓写锁`;
          worker.updatedAt = new Date().toISOString();
          changed = true;
        }
        continue;
      }

      worker.lockReason = undefined;
      changed = true;
      await this.launchWorkerAttempt(batch, worker, meta, { isResume: false });
    }

    if (changed) {
      this.persistAndBroadcast(batch);
    }
  }

  private async launchWorkerAttempt(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    meta: BatchRuntimeMeta,
    options: { isResume: boolean; followUpPrompt?: string; toolOverride?: ManagedCliTool },
  ): Promise<void> {
    const tool = options.toolOverride || worker.tool;
    worker.tool = tool;
    const now = new Date().toISOString();
    worker.status = "running";
    worker.startedAt = worker.startedAt || now;
    worker.updatedAt = now;
    worker.error = undefined;
    this.runningDispatches.add(worker.dispatchId);

    const callbackOrigin = this.getLoopbackOrigin?.() || "";
    const callbackUrl = callbackOrigin
      ? `${callbackOrigin}/local/orchestrations/mcp/${encodeURIComponent(worker.dispatchId)}`
      : "";

    let briefPath = worker.briefPath || "";
    if (!options.isResume || !briefPath) {
      try {
        const brief = this.buildWorkerBrief(batch, worker, meta, callbackOrigin);
        briefPath = brief.absPath;
        worker.briefPath = briefPath;
      } catch {
        // non-fatal if .cwm brief write fails
      }
    }

    let mcpConfigPath: string | undefined;
    if (tool === "claudecode-cli" && callbackUrl) {
      try {
        mcpConfigPath = writeTempMcpConfigFile(
          this.home,
          worker.dispatchId,
          callbackUrl,
          worker.callbackToken,
        );
      } catch {
        mcpConfigPath = undefined;
      }
    }

    const extraEnv: Record<string, string> = {
      CWM_BATCH_ID: batch.batchId,
      CWM_DISPATCH_ID: worker.dispatchId,
      CWM_WORKSPACE_ID: batch.workspaceId,
      ...(callbackOrigin
        ? {
            CWM_CALLBACK_URL: `${callbackOrigin}/local/orchestrations/callback/${encodeURIComponent(worker.dispatchId)}`,
            CWM_MCP_CALLBACK_URL: callbackUrl,
            CWM_CALLBACK_TOKEN: worker.callbackToken,
          }
        : {}),
    };

    const previousRunId = worker.cliRunIds[worker.cliRunIds.length - 1];
    const previousRun = previousRunId ? this.cliRunner.getRun(this.home, previousRunId) : null;
    const canNativeResume = Boolean(
      options.isResume &&
      previousRun &&
      isTier1CliTool(tool) &&
      previousRun.tool === tool &&
      previousRun.externalSessionId,
    );

    const effectivePrompt = options.isResume
      ? canNativeResume
        ? options.followUpPrompt || "请根据最新验收反馈继续完善修改并重新验证。"
        : [
            briefPath ? `请参考任务简报 ${briefPath}。` : "",
            previousRun?.finalSummary
              ? `上一轮结论摘要：${previousRun.finalSummary.slice(0, 1200)}`
              : "",
            `本轮追问/修补要求：${options.followUpPrompt || "请继续完善改动并重新验证。"}`,
          ]
            .filter(Boolean)
            .join("\n\n")
      : briefPath
        ? `请先阅读任务简报 ${briefPath}，严格在指定范围内完成任务：${worker.prompt}`
        : worker.prompt;

    const scopedTargets =
      worker.targetScope === "repository" && worker.repositoryId
        ? meta.repoTargets.filter((t) => t.repositoryId === worker.repositoryId)
        : meta.repoTargets;
    const repoTargets = await resolveAcceptanceRepoTargets(scopedTargets, worker.executionCwd);
    const gitBaseline = await captureWorkspaceGitBaseline(repoTargets);
    const resolvedCwd = path.resolve(worker.executionCwd);
    const addDirs = repoTargets
      .map((item) => path.resolve(item.folderPath))
      .filter((dir) => {
        const rel = path.relative(resolvedCwd, dir);
        return Boolean(rel) && (rel.startsWith("..") || path.isAbsolute(rel));
      });

    const configuredCommand =
      meta.configuredCommands.get(worker.dispatchId) || this.getConfiguredCommand?.(tool) || "";

    if (this.workerSessionManager && worker.agentId) {
      const workerPrompt = options.isResume
        ? options.followUpPrompt || "请根据最新验收反馈继续完善修改并重新验证。"
        : briefPath
          ? `请先阅读任务简报 ${briefPath}，严格在指定范围内完成任务：${worker.prompt}`
          : worker.prompt;
      try {
        const sessionRecord = this.workerSessionManager.startTurn({
          home: this.home,
          workspaceId: batch.workspaceId,
          ...(worker.workerSessionId ? { existingSessionId: worker.workerSessionId } : {}),
          batchId: batch.batchId,
          dispatchId: worker.dispatchId,
          ...(batch.parentSessionId ? { parentSessionId: batch.parentSessionId } : {}),
          ...(worker.repositoryId ? { repositoryId: worker.repositoryId } : {}),
          ...(worker.repositoryAlias ? { repositoryAlias: worker.repositoryAlias } : {}),
          agentId: worker.agentId,
          cwd: worker.executionCwd,
          ...(addDirs.length ? { additionalDirectories: addDirs } : {}),
          prompt: workerPrompt,
          displayPrompt: options.isResume ? options.followUpPrompt || worker.prompt : worker.prompt,
          permissionMode: worker.permissionMode,
          ...(worker.externalSessionId ? { resumeSessionId: worker.externalSessionId } : {}),
          ...(callbackUrl
            ? { callbackEndpoint: { url: callbackUrl, token: worker.callbackToken } }
            : {}),
          extraEnv,
          ...(briefPath ? { briefPath } : {}),
          overrides: this.getWorkerAgentOverrides?.(),
          gitBaseline,
          ...(meta.acceptanceRequirement
            ? { acceptanceRequirement: meta.acceptanceRequirement }
            : {}),
          onEvent: (event) => {
            if (event.kind === "session_ready") {
              worker.transport = event.transport;
              if (event.externalSessionId) worker.externalSessionId = event.externalSessionId;
              this.persistAndBroadcast(batch);
            } else if (event.kind === "plan_update") {
              this.syncLiveAcpPlan(batch, worker, meta, event.entries);
            }
          },
          onPermissionRequest: (permPrompt) =>
            this.bridgeAcpPermissionToDecisionGate(batch, worker, permPrompt),
          onTurnFinished: (record, result) =>
            this.handleWorkerSessionTurnFinished(batch.batchId, worker.dispatchId, record, result),
        });
        worker.workerSessionId = sessionRecord.sessionId;
        worker.transport = sessionRecord.transport;
        if (sessionRecord.externalSessionId) {
          worker.externalSessionId = sessionRecord.externalSessionId;
        }
        return;
      } catch (error) {
        this.runningDispatches.delete(worker.dispatchId);
        this.releaseLocks(worker.dispatchId);
        worker.status = "failed";
        worker.error = error instanceof Error ? error.message : String(error);
        worker.finishedAt = new Date().toISOString();
        worker.updatedAt = worker.finishedAt;
        return;
      }
    }

    try {
      const run = this.cliRunner.startRun({
        home: this.home,
        workspaceId: batch.workspaceId,
        batchId: batch.batchId,
        dispatchId: worker.dispatchId,
        ...(batch.parentSessionId ? { parentSessionId: batch.parentSessionId } : {}),
        ...(worker.repositoryId ? { repositoryId: worker.repositoryId } : {}),
        ...(worker.repositoryAlias ? { repositoryAlias: worker.repositoryAlias } : {}),
        tool,
        cwd: worker.executionCwd,
        prompt: effectivePrompt,
        displayPrompt: options.isResume ? options.followUpPrompt || worker.prompt : worker.prompt,
        configuredCommand,
        permissionMode: worker.permissionMode,
        ...(worker.cliThreadId ? { threadId: worker.cliThreadId } : {}),
        ...(previousRun ? { parentRunId: previousRun.runId } : {}),
        turnIndex: worker.cliRunIds.length + 1,
        resumeMode: options.isResume ? (canNativeResume ? "native" : "fallback_handoff") : "fresh",
        ...(canNativeResume && previousRun?.externalSessionId
          ? { resumeSessionId: previousRun.externalSessionId }
          : {}),
        ...(addDirs.length ? { addDirs } : {}),
        ...(briefPath ? { briefPath } : {}),
        ...(mcpConfigPath ? { mcpConfigPath } : {}),
        extraEnv,
        gitBaseline,
        ...(meta.acceptanceRequirement
          ? { acceptanceRequirement: meta.acceptanceRequirement }
          : {}),
      });
      worker.cliThreadId = worker.cliThreadId || run.threadId;
      worker.cliRunIds.push(run.runId);
      if (run.externalSessionId) worker.externalSessionId = run.externalSessionId;
    } catch (error) {
      if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
        try {
          fs.unlinkSync(mcpConfigPath);
        } catch {
          // ignore
        }
      }
      this.runningDispatches.delete(worker.dispatchId);
      this.releaseLocks(worker.dispatchId);
      worker.status = "failed";
      worker.error = error instanceof Error ? error.message : String(error);
      worker.finishedAt = new Date().toISOString();
      worker.updatedAt = worker.finishedAt;
    }
  }

  private async handleCliRunFinished(run: ManagedCliRunRecord): Promise<void> {
    if (!run.batchId || !run.dispatchId) return;
    const batch = this.liveBatches.get(run.batchId);
    if (!batch) return;
    const worker = batch.workers.find((w) => w.dispatchId === run.dispatchId);
    if (!worker) return;
    const meta = this.batchMeta.get(batch.batchId);

    this.runningDispatches.delete(worker.dispatchId);
    this.cancelPendingDecisionsForWorker(worker.dispatchId, batch);
    if (run.externalSessionId) worker.externalSessionId = run.externalSessionId;

    this.archiveWorkerSummaryAndReport(
      batch,
      worker,
      meta,
      run.finalSummary || "",
      run.finishedAt || new Date().toISOString(),
    );

    if (run.status !== "succeeded") {
      worker.status = run.status === "cancelled" ? "cancelled" : "failed";
      worker.error = run.error || (run.status === "cancelled" ? "已中止" : "子 Agent 执行失败");
      worker.finishedAt = run.finishedAt || new Date().toISOString();
      worker.updatedAt = worker.finishedAt;
      this.releaseLocks(worker.dispatchId);
      this.persistAndBroadcast(batch);
      await this.tickAllActiveBatches();
      return;
    }

    // Optional automatic review & retry loop (A2 policy)
    if (
      batch.autoReviewPolicy.enabled &&
      worker.permissionMode !== "plan" &&
      this.reviewWorker &&
      meta
    ) {
      worker.status = "reviewing";
      worker.updatedAt = new Date().toISOString();
      this.persistAndBroadcast(batch);
      try {
        const verdict = await this.reviewWorker({
          batch: sanitizeBatchForPublic(batch),
          worker,
          run,
          acceptanceRequirement: meta.acceptanceRequirement,
        });
        if (verdict) {
          const reviewRecord: WorkerReviewRecord = {
            attempt: worker.attempt,
            verdict: verdict.verdict,
            feedback: verdict.feedback,
            ...(verdict.missingItems?.length ? { missingItems: verdict.missingItems } : {}),
            reviewedAt: new Date().toISOString(),
          };
          worker.reviewHistory.push(reviewRecord);
          if (verdict.verdict === "changes_requested" && worker.attempt <= worker.maxRetries) {
            worker.attempt += 1;
            worker.status = "retrying";
            worker.updatedAt = new Date().toISOString();
            this.persistAndBroadcast(batch);
            const followUp = [
              `主 Agent 验收未通过（第 ${reviewRecord.attempt} 轮），请按以下反馈定向修补后重新验证：`,
              verdict.feedback,
              ...(verdict.missingItems?.length
                ? ["未覆盖项：", ...verdict.missingItems.map((m) => `- ${m}`)]
                : []),
            ].join("\n");
            await this.launchWorkerAttempt(batch, worker, meta, {
              isResume: true,
              followUpPrompt: followUp,
            });
            this.persistAndBroadcast(batch);
            return;
          }
        }
      } catch {
        // Review failure degrades cleanly without killing a succeeded worker run
      }
    }

    worker.status = "succeeded";
    worker.finishedAt = run.finishedAt || new Date().toISOString();
    worker.updatedAt = worker.finishedAt;
    this.releaseLocks(worker.dispatchId);
    this.persistAndBroadcast(batch);
    await this.tickAllActiveBatches();
  }

  private syncLiveAcpPlan(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    meta: BatchRuntimeMeta,
    entries: WorkerPlanEntry[],
  ): void {
    worker.livePlanEntries = entries.map((e) => ({ ...e }));
    try {
      const lines = [
        "---",
        `title: ${JSON.stringify(`${worker.title}（实时计划）`)}`,
        `dispatch_id: ${worker.dispatchId}`,
        `role: ${JSON.stringify(worker.role)}`,
        `agent_id: ${JSON.stringify(worker.agentId || worker.tool)}`,
        `reported_at: ${new Date().toISOString()}`,
        "---",
        "",
        `# ${worker.title}`,
        "",
        ...entries.map((entry) => {
          const mark =
            entry.status === "completed" ? "x" : entry.status === "in_progress" ? "~" : " ";
          const prio = entry.priority ? ` (${entry.priority})` : "";
          return `- [${mark}] ${entry.content}${prio}`;
        }),
        "",
      ];
      const slug = safeSlugFilename(`${worker.taskKey}-acp-plan`, "plan");
      const written = writeWorkspaceCwmFile(
        meta.workspaceDirectory,
        meta.mountedRepoDirs,
        `plans/${slug}.md`,
        lines.join("\n"),
      );
      const planId = `acp-plan-${worker.dispatchId}`;
      const existing = worker.reportedPlans.find((p) => p.id === planId);
      const now = new Date().toISOString();
      if (existing) {
        existing.relPath = written.relPath;
        existing.absPath = written.absPath;
        existing.reportedAt = now;
      } else {
        worker.reportedPlans.push({
          id: planId,
          title: `${worker.title}（实时计划）`,
          relPath: written.relPath,
          absPath: written.absPath,
          reportedAt: now,
        });
      }
    } catch {
      // non-fatal plan mirror write
    }
    this.persistAndBroadcast(batch);
  }

  private openDecisionGate(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    params: {
      question: string;
      context?: string;
      options?: string[];
      recommendedOption?: string;
      waitForAnswer?: boolean;
    },
  ): Promise<{ decisionId: string; status: string; answer?: string; answeredBy?: string }> {
    const decisionId = `dec-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
    const blocking = params.waitForAnswer !== false;
    const decision: WorkerDecisionRequest = {
      decisionId,
      batchId: batch.batchId,
      dispatchId: worker.dispatchId,
      workspaceId: batch.workspaceId,
      ...(batch.parentSessionId ? { parentSessionId: batch.parentSessionId } : {}),
      workerTitle: worker.title,
      workerRole: worker.role,
      tool: worker.tool,
      question: params.question,
      ...(params.context ? { context: params.context } : {}),
      ...(params.options?.length ? { options: params.options } : {}),
      ...(params.recommendedOption ? { recommendedOption: params.recommendedOption } : {}),
      blocking,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    batch.decisions.push(decision);
    if (blocking) {
      worker.status = "waiting_decision";
    }
    this.emit(batch.batchId, { type: "decision_opened", decision: { ...decision } });
    this.persistAndBroadcast(batch);

    if (!blocking) {
      return Promise.resolve({ decisionId, status: "pending" });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingDecisions.delete(decisionId);
        if (decision.status === "pending") {
          decision.status = "timed_out";
          decision.answeredAt = new Date().toISOString();
          if (worker.status === "waiting_decision") {
            worker.status = "running";
          }
          this.persistAndBroadcast(batch);
        }
        resolve({ decisionId, status: "timed_out" });
      }, this.decisionTimeoutMs);
      timer.unref();
      this.pendingDecisions.set(decisionId, {
        decisionId,
        batchId: batch.batchId,
        dispatchId: worker.dispatchId,
        resolve,
        timer,
      });
    });
  }

  private async bridgeAcpPermissionToDecisionGate(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    prompt: WorkerPermissionPrompt,
  ): Promise<WorkerPermissionDecision> {
    const optionNames = prompt.options.map((o) => o.name);
    const recommended =
      prompt.options.find((o) => o.kind === "allow_once")?.name ?? prompt.options[0]?.name;
    const contextLines: string[] = [];
    if (prompt.toolKind) contextLines.push(`操作类型：${prompt.toolKind}`);
    if (prompt.filePaths?.length) contextLines.push(`涉及路径：${prompt.filePaths.join("、")}`);
    if (prompt.rawInput !== undefined) {
      try {
        contextLines.push(`参数摘要：${JSON.stringify(prompt.rawInput).slice(0, 600)}`);
      } catch {
        // ignore unserializable input
      }
    }
    const res = await this.openDecisionGate(batch, worker, {
      question: `权限审批：${prompt.title}`,
      context: contextLines.join("\n") || undefined,
      options: optionNames,
      recommendedOption: recommended,
      waitForAnswer: true,
    });
    if (res.status !== "answered" || !res.answer) {
      return { outcome: "cancelled" };
    }
    const raw = res.answer.trim();
    const lower = raw.toLowerCase();
    const matched =
      prompt.options.find((o) => o.optionId === raw || o.name === raw) ??
      prompt.options.find(
        (o) => o.name.toLowerCase() === lower || lower.includes(o.name.toLowerCase()),
      );
    if (matched) {
      return { outcome: "selected", optionId: matched.optionId };
    }
    if (/(拒绝|取消|禁止|驳回|reject|deny|cancel|\bno\b)/i.test(raw)) {
      const rejectOpt =
        prompt.options.find((o) => o.kind === "reject_once") ??
        prompt.options.find((o) => o.kind === "reject_always");
      return rejectOpt
        ? { outcome: "selected", optionId: rejectOpt.optionId }
        : { outcome: "cancelled" };
    }
    if (/(始终|永久|一直|always)/i.test(raw)) {
      const alwaysOpt =
        prompt.options.find((o) => o.kind === "allow_always") ??
        prompt.options.find((o) => o.kind === "allow_once");
      return alwaysOpt
        ? { outcome: "selected", optionId: alwaysOpt.optionId }
        : { outcome: "cancelled" };
    }
    if (/(允许|同意|确认|放行|通过|allow|approve|yes|ok)/i.test(raw)) {
      const allowOpt =
        prompt.options.find((o) => o.kind === "allow_once") ??
        prompt.options.find((o) => o.kind === "allow_always");
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" };
    }
    return { outcome: "cancelled" };
  }

  /**
   * 保留高上限交卷摘要（20,000 字符），并在子 Agent 未显式调用 `cwm_report_plan` 且产出长报告时，
   * 自动把完整未截断正文落盘至 `<workspace>/.cwm/plans/` 并挂入 `reportedPlans`，
   * 避免 4,000 字符硬截断迫使主 Agent 二次返工，同时让 Workspace 产出聚合页可直接浏览完整方案。
   */
  private archiveWorkerSummaryAndReport(
    batch: OrchestrationBatchRecord,
    worker: WorkerDispatchRecord,
    meta: BatchRuntimeMeta | undefined,
    rawSummary: string,
    reportedAt: string,
  ): void {
    const trimmed = rawSummary.trim();
    if (!trimmed) return;
    if (!worker.workerSummary) {
      worker.workerSummary = {
        summary: trimmed.slice(0, 20_000),
        reportedAt,
      };
    }
    const hasExplicitOrArchivedPlan = worker.reportedPlans.some(
      (p) => !p.id.startsWith("acp-plan-"),
    );
    if (
      !hasExplicitOrArchivedPlan &&
      trimmed.length >= 300 &&
      meta?.workspaceDirectory &&
      fs.existsSync(meta.workspaceDirectory)
    ) {
      try {
        const planId = `ar-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
        const reportTitle = worker.title || worker.role || "子 Agent 调研报告";
        const slug = safeSlugFilename(`${worker.taskKey}-${reportTitle}`, "report");
        const content = trimmed.startsWith("---")
          ? trimmed
          : [
              "---",
              `title: ${JSON.stringify(reportTitle)}`,
              `dispatch_id: ${worker.dispatchId}`,
              `role: ${JSON.stringify(worker.role)}`,
              `agent_id: ${JSON.stringify(worker.agentId || worker.tool)}`,
              `permission_mode: ${JSON.stringify(worker.permissionMode)}`,
              `auto_archived: true`,
              `reported_at: ${reportedAt}`,
              "---",
              "",
              trimmed,
              "",
            ].join("\n");
        const written = writeWorkspaceCwmFile(
          meta.workspaceDirectory,
          meta.mountedRepoDirs,
          `plans/${slug}-${planId.slice(-4)}.md`,
          content,
        );
        const reported: WorkerReportedPlan = {
          id: planId,
          title: reportTitle,
          relPath: written.relPath,
          absPath: written.absPath,
          reportedAt,
        };
        worker.reportedPlans.push(reported);
        this.emit(batch.batchId, {
          type: "plan_reported",
          batchId: batch.batchId,
          dispatchId: worker.dispatchId,
          plan: reported,
        });
      } catch {
        // non-fatal archival failure must not block batch completion
      }
    }
  }

  private async handleWorkerSessionTurnFinished(
    batchId: string,
    dispatchId: string,
    record: ManagedWorkerSessionRecord,
    result: WorkerTurnResult,
  ): Promise<void> {
    const batch = this.liveBatches.get(batchId);
    if (!batch) return;
    const worker = batch.workers.find((w) => w.dispatchId === dispatchId);
    if (!worker) return;
    const meta = this.batchMeta.get(batch.batchId);

    this.runningDispatches.delete(worker.dispatchId);
    this.cancelPendingDecisionsForWorker(worker.dispatchId, batch);
    worker.transport = record.transport;
    if (record.externalSessionId) worker.externalSessionId = record.externalSessionId;
    if (record.planEntries?.length) worker.livePlanEntries = record.planEntries;

    this.archiveWorkerSummaryAndReport(
      batch,
      worker,
      meta,
      result.summary || record.finalSummary || "",
      record.finishedAt || new Date().toISOString(),
    );

    if (record.status !== "succeeded") {
      worker.status = record.status === "cancelled" ? "cancelled" : "failed";
      worker.error =
        record.error ||
        result.error ||
        (record.status === "cancelled" ? "已中止" : "子 Agent 执行失败");
      worker.finishedAt = record.finishedAt || new Date().toISOString();
      worker.updatedAt = worker.finishedAt;
      this.releaseLocks(worker.dispatchId);
      this.persistAndBroadcast(batch);
      await this.tickAllActiveBatches();
      return;
    }

    if (
      batch.autoReviewPolicy.enabled &&
      worker.permissionMode !== "plan" &&
      record.transport !== "desktop_handoff" &&
      this.reviewWorker &&
      meta
    ) {
      worker.status = "reviewing";
      worker.updatedAt = new Date().toISOString();
      this.persistAndBroadcast(batch);
      try {
        const verdict = await this.reviewWorker({
          batch: sanitizeBatchForPublic(batch),
          worker,
          run: {
            finalSummary: record.finalSummary || result.summary,
            output: record.finalSummary || result.summary || "",
            acceptance: record.acceptance,
          },
          acceptanceRequirement: meta.acceptanceRequirement,
        });
        if (verdict) {
          const reviewRecord: WorkerReviewRecord = {
            attempt: worker.attempt,
            verdict: verdict.verdict,
            feedback: verdict.feedback,
            ...(verdict.missingItems?.length ? { missingItems: verdict.missingItems } : {}),
            reviewedAt: new Date().toISOString(),
          };
          worker.reviewHistory.push(reviewRecord);
          if (verdict.verdict === "changes_requested" && worker.attempt <= worker.maxRetries) {
            worker.attempt += 1;
            worker.status = "retrying";
            worker.updatedAt = new Date().toISOString();
            this.persistAndBroadcast(batch);
            const followUp = [
              `主 Agent 验收未通过（第 ${reviewRecord.attempt} 轮），请按以下反馈定向修补后重新验证：`,
              verdict.feedback,
              ...(verdict.missingItems?.length
                ? ["未覆盖项：", ...verdict.missingItems.map((m) => `- ${m}`)]
                : []),
            ].join("\n");
            await this.launchWorkerAttempt(batch, worker, meta, {
              isResume: true,
              followUpPrompt: followUp,
            });
            this.persistAndBroadcast(batch);
            return;
          }
        }
      } catch {
        // Review failure degrades cleanly
      }
    }

    worker.status = "succeeded";
    worker.finishedAt = record.finishedAt || new Date().toISOString();
    worker.updatedAt = worker.finishedAt;
    this.releaseLocks(worker.dispatchId);
    this.persistAndBroadcast(batch);
    await this.tickAllActiveBatches();
  }

  /** 验证回调请求身份并构造对应子 Agent 的回环处理器。 */
  resolveCallbackHandlers(
    dispatchId: string,
    providedToken?: string | null,
  ): OrchestrationCallbackHandlers | null {
    const batchId = this.dispatchToBatch.get(dispatchId);
    if (!batchId) return null;
    const batch = this.liveBatches.get(batchId);
    if (!batch) return null;
    const worker = batch.workers.find((w) => w.dispatchId === dispatchId);
    if (!worker || !verifyCallbackToken(worker.callbackToken, providedToken)) {
      return null;
    }
    const meta = this.batchMeta.get(batchId);

    return {
      reportPlan: async ({ title, markdown, targetFiles }) => {
        if (!meta) throw new Error("批次上下文已失效");
        const planId = `rp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
        const slug = safeSlugFilename(`${worker.taskKey}-${title}`, "plan");
        const content = markdown.trimStart().startsWith("---")
          ? markdown
          : [
              "---",
              `title: ${JSON.stringify(title)}`,
              `dispatch_id: ${worker.dispatchId}`,
              `role: ${JSON.stringify(worker.role)}`,
              `reported_at: ${new Date().toISOString()}`,
              "---",
              "",
              markdown.trim(),
              "",
            ].join("\n");
        const written = writeWorkspaceCwmFile(
          meta.workspaceDirectory,
          meta.mountedRepoDirs,
          `plans/${slug}-${planId.slice(-4)}.md`,
          content,
        );
        const reported: WorkerReportedPlan = {
          id: planId,
          title,
          relPath: written.relPath,
          absPath: written.absPath,
          ...(targetFiles?.length ? { targetFiles } : {}),
          reportedAt: new Date().toISOString(),
        };
        worker.reportedPlans.push(reported);
        this.emit(batch.batchId, {
          type: "plan_reported",
          batchId: batch.batchId,
          dispatchId: worker.dispatchId,
          plan: reported,
        });
        this.persistAndBroadcast(batch);
        return { id: reported.id, relPath: reported.relPath, title: reported.title };
      },

      askSupervisor: async (params) => this.openDecisionGate(batch, worker, params),

      workerDone: async ({ summary, verificationCommand, verificationPassed, risks }) => {
        worker.workerSummary = {
          summary,
          ...(verificationCommand ? { verificationCommand } : {}),
          ...(verificationPassed !== undefined ? { verificationPassed } : {}),
          ...(risks?.length ? { risks } : {}),
          reportedAt: new Date().toISOString(),
        };
        this.persistAndBroadcast(batch);
        return { recorded: true };
      },
    };
  }

  /** 开发者或主 Agent 回答 Decision Gate 提问，立即唤醒挂起中的子 Agent。 */
  answerDecision(
    decisionId: string,
    answer: string,
    answeredBy: "supervisor" | "user" = "user",
  ): WorkerDecisionRequest {
    const cleanAnswer = answer.trim();
    if (!cleanAnswer) throw new Error("回复内容不能为空");

    for (const batch of this.liveBatches.values()) {
      const decision = batch.decisions.find((d) => d.decisionId === decisionId);
      if (!decision) continue;
      if (decision.status !== "pending") {
        throw new Error(`该决策单当前状态为 ${decision.status}，无法重复答复`);
      }
      decision.status = "answered";
      decision.answer = cleanAnswer;
      decision.answeredBy = answeredBy;
      decision.answeredAt = new Date().toISOString();

      const worker = batch.workers.find((w) => w.dispatchId === decision.dispatchId);
      if (worker && worker.status === "waiting_decision") {
        const hasOtherPending = batch.decisions.some(
          (d) => d.dispatchId === worker.dispatchId && d.status === "pending",
        );
        if (!hasOtherPending) worker.status = "running";
      }

      const handle = this.pendingDecisions.get(decisionId);
      if (handle) {
        clearTimeout(handle.timer);
        this.pendingDecisions.delete(decisionId);
        handle.resolve({
          decisionId,
          status: "answered",
          answer: cleanAnswer,
          answeredBy,
        });
      }

      this.emit(batch.batchId, { type: "decision_answered", decision: { ...decision } });
      this.persistAndBroadcast(batch);
      return { ...decision };
    }
    throw new Error("未找到待拍板的决策提问单");
  }

  /** 手动对指定子 Agent 发起追问或打回续跑（支持重用历史落盘批次）。 */
  async resumeWorker(
    batchId: string,
    dispatchId: string,
    feedback: string,
    options?: {
      workspaceDirectory: string;
      repoTargets: AcceptanceRepoTarget[];
      acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"];
      tool?: ManagedCliTool;
    },
  ): Promise<PublicOrchestrationBatch> {
    const cleanFeedback = feedback.trim();
    if (!cleanFeedback) throw new Error("请填写追问或打回修补指令");
    let batch = this.liveBatches.get(batchId) ?? loadBatchRecord(this.home, batchId);
    if (!batch) throw new Error("未找到对应的编排批次");
    const worker = batch.workers.find((w) => w.dispatchId === dispatchId);
    if (!worker) throw new Error("未找到对应的子 Agent 任务");
    if (worker.status === "running" || worker.status === "waiting_decision") {
      throw new Error("该子 Agent 仍在运行中，请等待本轮结束或先中止后再续跑");
    }

    this.liveBatches.set(batch.batchId, batch);
    this.dispatchToBatch.set(worker.dispatchId, batch.batchId);
    let meta = this.batchMeta.get(batch.batchId);
    if (!meta && options) {
      meta = {
        workspaceDirectory: path.resolve(options.workspaceDirectory),
        repoTargets: options.repoTargets,
        mountedRepoDirs: options.repoTargets.map((r) => path.resolve(r.folderPath)).filter(Boolean),
        acceptanceRequirement: options.acceptanceRequirement,
        configuredCommands: new Map(),
      };
      this.batchMeta.set(batch.batchId, meta);
    }
    if (!meta) throw new Error("缺少该批次的本机工作区上下文，无法续跑");

    const lockRes = this.tryAcquireLocks(batch, worker, meta);
    if (!lockRes.ok) {
      throw new Error(`目标仓库当前正被「${lockRes.holderTitle}」占用写锁，请稍后再试`);
    }

    worker.attempt += 1;
    worker.finishedAt = undefined;
    await this.launchWorkerAttempt(batch, worker, meta, {
      isResume: true,
      followUpPrompt: cleanFeedback,
      toolOverride: options?.tool,
    });
    this.persistAndBroadcast(batch);
    return sanitizeBatchForPublic(batch);
  }

  /** 手动触发主 Agent 对指定子 Agent 最近一轮产出执行结构化验收。 */
  async triggerManualReview(
    batchId: string,
    dispatchId: string,
    acceptanceRequirement?: ManagedCliAcceptanceReport["requirement"],
  ): Promise<{ batch: PublicOrchestrationBatch; review: WorkerReviewRecord }> {
    if (!this.reviewWorker) {
      throw new Error("当前客户端未配置 AI 模型路由，无法执行自动验收");
    }
    const batch = this.liveBatches.get(batchId) ?? loadBatchRecord(this.home, batchId);
    if (!batch) throw new Error("未找到对应的编排批次");
    const worker = batch.workers.find((w) => w.dispatchId === dispatchId);
    if (!worker) throw new Error("未找到对应的子 Agent 任务");
    const latestRunId = worker.cliRunIds[worker.cliRunIds.length - 1];
    const cliRun = latestRunId ? this.cliRunner.getRun(this.home, latestRunId) : null;
    const workerSession =
      !cliRun && worker.workerSessionId && this.workerSessionManager
        ? this.workerSessionManager.getSession(this.home, worker.workerSessionId)
        : null;
    const reviewRun = cliRun
      ? cliRun
      : workerSession
        ? {
            finalSummary: workerSession.finalSummary,
            output: workerSession.finalSummary || "",
            acceptance: workerSession.acceptance,
          }
        : null;
    if (!reviewRun) throw new Error("该子 Agent 暂无已完成的运行记录");

    const verdict = await this.reviewWorker({
      batch: sanitizeBatchForPublic(batch),
      worker,
      run: reviewRun,
      acceptanceRequirement:
        acceptanceRequirement ?? this.batchMeta.get(batchId)?.acceptanceRequirement,
    });
    if (!verdict) throw new Error("未能生成验收结论，请检查 AI 模型配置");

    const review: WorkerReviewRecord = {
      attempt: worker.attempt,
      verdict: verdict.verdict,
      feedback: verdict.feedback,
      ...(verdict.missingItems?.length ? { missingItems: verdict.missingItems } : {}),
      reviewedAt: new Date().toISOString(),
    };
    worker.reviewHistory.push(review);
    saveBatchRecord(this.home, batch);
    const pub = sanitizeBatchForPublic(batch);
    this.emit(batch.batchId, { type: "batch_updated", batch: pub });
    return { batch: pub, review };
  }

  cancelWorker(batchId: string, dispatchId: string): PublicOrchestrationBatch | null {
    const batch = this.liveBatches.get(batchId) ?? loadBatchRecord(this.home, batchId);
    if (!batch) return null;
    const worker = batch.workers.find((w) => w.dispatchId === dispatchId);
    if (!worker) return null;
    this.cancelPendingDecisionsForWorker(worker.dispatchId, batch);
    const latestRunId = worker.cliRunIds[worker.cliRunIds.length - 1];
    if (latestRunId && this.cliRunner.isActive(latestRunId)) {
      this.cliRunner.cancelRun(this.home, latestRunId);
    }
    if (worker.workerSessionId && this.workerSessionManager) {
      void this.workerSessionManager.cancelSession(worker.workerSessionId);
    }
    this.runningDispatches.delete(worker.dispatchId);
    this.releaseLocks(worker.dispatchId);
    worker.status = "cancelled";
    worker.error = "已由用户手动中止";
    worker.finishedAt = new Date().toISOString();
    worker.updatedAt = worker.finishedAt;
    this.persistAndBroadcast(batch);
    void this.tickAllActiveBatches();
    return sanitizeBatchForPublic(batch);
  }

  cancelBatch(batchId: string): PublicOrchestrationBatch | null {
    const batch = this.liveBatches.get(batchId) ?? loadBatchRecord(this.home, batchId);
    if (!batch) return null;
    for (const worker of batch.workers) {
      if (
        worker.status === "queued" ||
        worker.status === "waiting_lock" ||
        worker.status === "running" ||
        worker.status === "waiting_decision" ||
        worker.status === "reviewing" ||
        worker.status === "retrying"
      ) {
        this.cancelPendingDecisionsForWorker(worker.dispatchId, batch);
        const latestRunId = worker.cliRunIds[worker.cliRunIds.length - 1];
        if (latestRunId && this.cliRunner.isActive(latestRunId)) {
          this.cliRunner.cancelRun(this.home, latestRunId);
        }
        this.runningDispatches.delete(worker.dispatchId);
        this.releaseLocks(worker.dispatchId);
        worker.status = "cancelled";
        worker.error = "整批编排已中止";
        worker.finishedAt = new Date().toISOString();
        worker.updatedAt = worker.finishedAt;
      }
    }
    this.persistAndBroadcast(batch);
    return sanitizeBatchForPublic(batch);
  }

  cancelAll(): void {
    for (const batchId of [...this.liveBatches.keys()]) {
      this.cancelBatch(batchId);
    }
    for (const handle of this.pendingDecisions.values()) {
      clearTimeout(handle.timer);
      handle.resolve({ decisionId: handle.decisionId, status: "cancelled" });
    }
    this.pendingDecisions.clear();
  }

  getBatch(batchId: string): PublicOrchestrationBatch | null {
    const live = this.liveBatches.get(batchId);
    if (live) return sanitizeBatchForPublic(live);
    const disk = loadBatchRecord(this.home, batchId);
    if (!disk) return null;
    const healed = healStaleBatchOnLoad(disk, false);
    if (healed.mutated) saveBatchRecord(this.home, healed.batch);
    return sanitizeBatchForPublic(healed.batch);
  }

  listBatches(filter?: {
    workspaceId?: string;
    parentSessionId?: string;
  }): PublicOrchestrationBatch[] {
    const byId = new Map<string, OrchestrationBatchRecord>();
    for (const disk of loadAllDiskBatches(this.home)) {
      const isLive = this.liveBatches.has(disk.batchId);
      const healed = healStaleBatchOnLoad(disk, isLive);
      if (healed.mutated) saveBatchRecord(this.home, healed.batch);
      byId.set(healed.batch.batchId, healed.batch);
    }
    for (const live of this.liveBatches.values()) {
      byId.set(live.batchId, live);
    }
    return [...byId.values()]
      .filter((b) => (!filter?.workspaceId ? true : b.workspaceId === filter.workspaceId))
      .filter((b) =>
        !filter?.parentSessionId ? true : b.parentSessionId === filter.parentSessionId,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 40)
      .map(sanitizeBatchForPublic);
  }

  subscribeBatch(batchId: string, listener: (event: OrchestrationStreamEvent) => void): () => void {
    let set = this.listeners.get(batchId);
    if (!set) {
      set = new Set();
      this.listeners.set(batchId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(batchId);
    };
  }

  activeCount(): number {
    return this.liveBatches.size;
  }
}
