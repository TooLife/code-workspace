import type { ManagedCliPermissionMode, ManagedCliTool } from "../tools/cli-adapters.ts";
import type {
  WorkerAgentId,
  WorkerPlanEntry,
  WorkerTransportKind,
} from "../worker-agents/types.ts";

/**
 * 隔离模式契约：
 * - `"workspace"`（当前一期默认）：跨仓天然并行、同仓写锁串行，直接操作 Workspace 挂载目录；
 * - `"child_worktree"`（预留扩展位）：未来同仓强并发写入时派生独立临时 worktree。
 */
export type WorkerIsolationMode = "workspace" | "child_worktree";

export type WorkerTargetScope = "workspace" | "repository";

export type WorkerDispatchStatus =
  | "queued"
  | "waiting_lock"
  | "running"
  | "waiting_decision"
  | "reviewing"
  | "retrying"
  | "succeeded"
  | "failed"
  | "cancelled";

export type OrchestrationBatchStatus =
  | "planned"
  | "running"
  | "waiting_decision"
  | "reviewing"
  | "completed"
  | "partial_failed"
  | "cancelled";

export type WorkerDecisionStatus = "pending" | "answered" | "timed_out" | "cancelled";

export type WorkerReportedPlan = {
  id: string;
  title: string;
  relPath: string;
  absPath: string;
  targetFiles?: string[];
  reportedAt: string;
};

export type WorkerCompletionSummary = {
  summary: string;
  verificationCommand?: string;
  verificationPassed?: boolean;
  risks?: string[];
  reportedAt: string;
};

export type WorkerReviewRecord = {
  attempt: number;
  verdict: "approved" | "changes_requested";
  feedback: string;
  missingItems?: string[];
  reviewedAt: string;
};

export type WorkerDecisionRequest = {
  decisionId: string;
  batchId: string;
  dispatchId: string;
  workspaceId: string;
  parentSessionId?: string;
  workerTitle: string;
  workerRole: string;
  tool: ManagedCliTool;
  question: string;
  context?: string;
  options?: string[];
  recommendedOption?: string;
  blocking: boolean;
  status: WorkerDecisionStatus;
  answeredBy?: "supervisor" | "user";
  answer?: string;
  createdAt: string;
  answeredAt?: string;
};

export type WorkerDispatchRecord = {
  dispatchId: string;
  batchId: string;
  workspaceId: string;
  parentSessionId?: string;
  taskKey: string;
  role: string;
  title: string;
  prompt: string;
  repositoryId?: string;
  repositoryAlias?: string;
  targetScope: WorkerTargetScope;
  isolationMode: WorkerIsolationMode;
  executionCwd: string;
  tool: ManagedCliTool;
  agentId?: WorkerAgentId;
  transport?: WorkerTransportKind;
  permissionMode: ManagedCliPermissionMode;
  dependsOn: string[];
  status: WorkerDispatchStatus;
  attempt: number;
  maxRetries: number;
  cliThreadId?: string;
  cliRunIds: string[];
  workerSessionId?: string;
  livePlanEntries?: WorkerPlanEntry[];
  externalSessionId?: string;
  briefPath?: string;
  reportedPlans: WorkerReportedPlan[];
  workerSummary?: WorkerCompletionSummary;
  reviewHistory: WorkerReviewRecord[];
  error?: string;
  lockReason?: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
  /** 仅驻留本机磁盘 `0o600` 文件，对外响应统一脱敏剔除。 */
  callbackToken: string;
};

export type PublicWorkerDispatch = Omit<WorkerDispatchRecord, "callbackToken">;

export type AutoReviewPolicy = {
  enabled: boolean;
  maxRetriesPerWorker: number;
};

export type OrchestrationBatchRecord = {
  batchId: string;
  workspaceId: string;
  workspaceSlug?: string;
  parentSessionId?: string;
  parentCardId?: string;
  title: string;
  goal: string;
  status: OrchestrationBatchStatus;
  autoReviewPolicy: AutoReviewPolicy;
  workers: WorkerDispatchRecord[];
  decisions: WorkerDecisionRequest[];
  summaryMd?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
};

export type PublicOrchestrationBatch = Omit<OrchestrationBatchRecord, "workers"> & {
  workers: PublicWorkerDispatch[];
};

export type OrchestrationBatchSummary = {
  batchId: string;
  workspaceId: string;
  workspaceSlug?: string;
  parentSessionId?: string;
  title: string;
  status: OrchestrationBatchStatus;
  workerCount: number;
  succeededCount: number;
  runningCount: number;
  pendingDecisionCount: number;
  createdAt: string;
  updatedAt: string;
};

export type OrchestrationStreamEvent =
  | { type: "snapshot"; batch: PublicOrchestrationBatch }
  | { type: "batch_updated"; batch: PublicOrchestrationBatch }
  | { type: "plan_reported"; batchId: string; dispatchId: string; plan: WorkerReportedPlan }
  | { type: "decision_opened"; decision: WorkerDecisionRequest }
  | { type: "decision_answered"; decision: WorkerDecisionRequest }
  | { type: "done"; batch: PublicOrchestrationBatch };

export function sanitizeBatchForPublic(batch: OrchestrationBatchRecord): PublicOrchestrationBatch {
  return {
    ...batch,
    workers: batch.workers.map(({ callbackToken: _secret, ...rest }) => ({
      ...rest,
      cliRunIds: [...rest.cliRunIds],
      dependsOn: [...rest.dependsOn],
      ...(rest.livePlanEntries
        ? { livePlanEntries: rest.livePlanEntries.map((e) => ({ ...e })) }
        : {}),
      reportedPlans: rest.reportedPlans.map((p) => ({ ...p })),
      reviewHistory: rest.reviewHistory.map((r) => ({ ...r })),
    })),
    decisions: batch.decisions.map((d) => ({ ...d })),
  };
}
