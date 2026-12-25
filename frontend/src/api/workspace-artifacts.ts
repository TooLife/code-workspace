import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch, readSseStream } from "./client.ts";
import type { ManagedCliPermissionMode, ManagedCliTool } from "./local.ts";

export type GitDiffScope = "working_tree" | "vs_base";
export type FileRiskTag = "ddl_or_script" | "config" | "dependency" | "test";

export type PlanArtifactSource =
  | "antigravity"
  | "claude"
  | "cursor"
  | "codex"
  | "grok"
  | "opencode"
  | "managed_cli"
  | "orchestration"
  | "predev"
  | "handoff"
  | "pinned"
  | "workspace_doc";

export type PlanReconciliation = {
  plannedFiles: string[];
  matchedChanged: string[];
  untouchedPlanned: string[];
  unplannedChanged: string[];
};

export type PlanArtifact = {
  id: string;
  title: string;
  source: PlanArtifactSource;
  toolLabel: string;
  agentTool?: string;
  role?: string;
  taskKey?: string;
  repositoryAlias?: string;
  status: "draft" | "adopted" | "superseded";
  pinned: boolean;
  updatedAt: string;
  filePath?: string;
  relPath?: string;
  contentKey: string;
  sessionId?: string;
  dispatchId?: string;
  runId?: string;
  previewExcerpt: string;
  todoSummary?: {
    total: number;
    done: number;
    items: Array<{ text: string; status: string }>;
  };
  reconciliation?: PlanReconciliation;
};

export type ArtifactAttribution = {
  tool: string;
  label: string;
  sessionId?: string;
  dispatchId?: string;
  runId?: string;
  action?: "created" | "edited";
};

export type DiffFileArtifact = {
  id: string;
  repositoryId?: string;
  repoAlias: string;
  path: string;
  status: "M" | "A" | "D" | "R" | "U" | "??";
  insertions: number;
  deletions: number;
  binary: boolean;
  isNewFile: boolean;
  staged: boolean;
  unstaged: boolean;
  riskTags: FileRiskTag[];
  contentKey: string;
  attributedTo?: ArtifactAttribution;
};

export type ContainerFileArtifact = {
  id: string;
  name: string;
  relPath: string;
  absPath?: string;
  displayTitle?: string;
  kind: "markdown" | "image" | "code" | "text" | "binary";
  category: "cwm_slot" | "workspace_root" | "agent_media";
  sizeBytes: number;
  updatedAt: string;
  sourceTool?: string;
  sessionId?: string;
  dispatchId?: string;
  role?: string;
  taskKey?: string;
  repositoryAlias?: string;
  attributedTo?: ArtifactAttribution;
  contentKey: string;
};

export type VerificationStatus = "passed" | "failed" | "running" | "unknown";

export type VerificationArtifact = {
  id: string;
  command: string;
  status: VerificationStatus;
  sourceTool: string;
  toolLabel: string;
  dispatchId?: string;
  runId?: string;
  sessionId?: string;
  timestamp: string;
  outputExcerpt: string;
};

export type ArtifactTimelineItem = {
  id: string;
  timestamp: string;
  kind: "plan" | "dispatch" | "decision" | "diff" | "verification" | "review";
  title: string;
  detail: string;
  tool?: string;
  toolLabel?: string;
  role?: string;
  repositoryAlias?: string;
  dispatchId?: string;
  sessionId?: string;
  artifactId?: string;
};

export type WorkspaceArtifactRepoSummary = {
  repositoryId?: string;
  alias: string;
  branch: string;
  baseRef: string;
  changedFiles: number;
  newFiles: number;
  insertions: number;
  deletions: number;
  aheadCommits: Array<{
    sha: string;
    shortSha: string;
    subject: string;
    author: string;
    authoredAt: string;
  }>;
  available: boolean;
  unavailableReason?: string;
};

export type WorkspaceArtifactsSnapshot = {
  workspaceId: string;
  workspaceDirectory: string;
  scope: GitDiffScope;
  collectedAt: string;
  summary: {
    planCount: number;
    adoptedPlanTitle?: string;
    scannedRepos: number;
    changedRepos: number;
    changedFiles: number;
    newFiles: number;
    insertions: number;
    deletions: number;
    riskFilesCount: number;
    containerFilesCount: number;
    activeWorkersCount: number;
    pendingDecisionsCount: number;
    latestVerificationStatus: VerificationStatus | "none";
  };
  repos: WorkspaceArtifactRepoSummary[];
  plans: PlanArtifact[];
  diffs: DiffFileArtifact[];
  newFiles: DiffFileArtifact[];
  containerFiles: ContainerFileArtifact[];
  verifications: VerificationArtifact[];
  timeline: ArtifactTimelineItem[];
};

export type ArtifactContentResponse = {
  kind: "plan" | "diff" | "file" | "image";
  title: string;
  format: "markdown" | "diff" | "text" | "image" | "binary";
  content: string;
  truncated?: boolean;
  binary?: boolean;
  filePath?: string;
  relPath?: string;
  repoAlias?: string;
  mediaUrl?: string;
  sizeBytes?: number;
};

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
  status: "pending" | "answered" | "timed_out" | "cancelled";
  answeredBy?: "supervisor" | "user";
  answer?: string;
  createdAt: string;
  answeredAt?: string;
};

export type WorkerAgentId = "claude" | "grok" | "codex" | "antigravity";
export type WorkerTransportKind = "acp" | "stream_json" | "desktop_handoff";

export type WorkerPlanEntry = {
  content: string;
  priority?: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
};

export type WorkerAgentAvailability = {
  agentId: WorkerAgentId;
  displayName: string;
  shortLabel: string;
  available: boolean;
  activeTransport: WorkerTransportKind | null;
  transports: Array<{
    kind: WorkerTransportKind;
    available: boolean;
    executable?: string;
    args?: string[];
    note?: string;
  }>;
  capabilities: {
    streaming: boolean;
    nativePlanStream: boolean;
    interactivePermissions: boolean;
    mcpInjection: boolean;
    multiTurnPersistent: boolean;
  };
  installHint?: string;
};

export type WorkerAgentOverrides = Partial<
  Record<
    WorkerAgentId,
    {
      acpCommand?: string;
      cliCommand?: string;
      appCommand?: string;
      preferredTransport?: WorkerTransportKind;
    }
  >
>;

export type WorkerAgentCatalogResponse = {
  agents: WorkerAgentAvailability[];
  overrides: WorkerAgentOverrides;
};

export function workerTransportLabel(transport: WorkerTransportKind | null | undefined): string {
  if (transport === "acp") return "ACP";
  if (transport === "stream_json") return "Stream";
  if (transport === "desktop_handoff") return "App 交接";
  return "未安装";
}

export function workerAgentDisplayName(agentId?: WorkerAgentId, fallbackTool?: string): string {
  if (agentId === "claude") return "Claude";
  if (agentId === "grok") return "Grok";
  if (agentId === "codex") return "Codex";
  if (agentId === "antigravity") return "Antigravity";
  return fallbackTool || "Worker";
}

export type PublicWorkerDispatch = {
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
  targetScope: "workspace" | "repository";
  isolationMode: "workspace" | "child_worktree";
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
  reportedPlans: Array<{
    id: string;
    title: string;
    relPath: string;
    absPath: string;
    targetFiles?: string[];
    reportedAt: string;
  }>;
  workerSummary?: {
    summary: string;
    verificationCommand?: string;
    verificationPassed?: boolean;
    risks?: string[];
    reportedAt: string;
  };
  reviewHistory: Array<{
    attempt: number;
    verdict: "approved" | "changes_requested";
    feedback: string;
    missingItems?: string[];
    reviewedAt: string;
  }>;
  error?: string;
  lockReason?: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
};

export type PublicOrchestrationBatch = {
  batchId: string;
  workspaceId: string;
  workspaceSlug?: string;
  parentSessionId?: string;
  parentCardId?: string;
  title: string;
  goal: string;
  status: OrchestrationBatchStatus;
  autoReviewPolicy: {
    enabled: boolean;
    maxRetriesPerWorker: number;
  };
  workers: PublicWorkerDispatch[];
  decisions: WorkerDecisionRequest[];
  summaryMd?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
};

export function isOrchestrationBatchActive(batch?: PublicOrchestrationBatch | null): boolean {
  if (!batch) return false;
  return (
    batch.status === "planned" ||
    batch.status === "running" ||
    batch.status === "waiting_decision" ||
    batch.status === "reviewing"
  );
}

export function useWorkspaceArtifacts(workspaceId: string, scope: GitDiffScope, enabled: boolean) {
  return useQuery({
    queryKey: ["workspace-artifacts", workspaceId, scope],
    queryFn: () =>
      apiFetch<WorkspaceArtifactsSnapshot>(
        `/local/workspaces/${encodeURIComponent(workspaceId)}/artifacts?scope=${encodeURIComponent(scope)}`,
      ),
    enabled: enabled && Boolean(workspaceId),
    staleTime: 8_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useWorkspaceArtifactContent(
  workspaceId: string,
  contentKey: string,
  scope: GitDiffScope,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["workspace-artifact-content", workspaceId, contentKey, scope],
    queryFn: () =>
      apiFetch<ArtifactContentResponse>(
        `/local/workspaces/${encodeURIComponent(workspaceId)}/artifacts/content?key=${encodeURIComponent(contentKey)}&scope=${encodeURIComponent(scope)}`,
      ),
    enabled: enabled && Boolean(workspaceId && contentKey),
    staleTime: 10_000,
    retry: false,
  });
}

export function usePinWorkspacePlan() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      title?: string;
      contentKey?: string;
      markdown?: string;
      source?: PlanArtifactSource;
      sourceRef?: string;
      adopt?: boolean;
      syncHandoff?: boolean;
    }) =>
      apiFetch<{
        pinned: { id: string; title: string; relPath: string };
        absPath: string;
        handoffPath?: string;
      }>(`/local/workspaces/${encodeURIComponent(input.workspaceId)}/artifacts/pin`, {
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          contentKey: input.contentKey,
          markdown: input.markdown,
          source: input.source,
          sourceRef: input.sourceRef,
          adopt: input.adopt,
          syncHandoff: input.syncHandoff,
        }),
      }),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
    },
  });
}

export function useOpenWorkspaceArtifact() {
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      action: "reveal" | "ide";
      filePath?: string;
      contentKey?: string;
      ide?: string;
    }) =>
      apiFetch<{ opened: boolean; filePath: string }>(
        `/local/workspaces/${encodeURIComponent(input.workspaceId)}/artifacts/open`,
        {
          method: "POST",
          body: JSON.stringify({
            action: input.action,
            filePath: input.filePath,
            contentKey: input.contentKey,
            ide: input.ide,
          }),
        },
      ),
  });
}

export function useDispatchPlanArtifact() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      title?: string;
      contentKey?: string;
      markdown?: string;
      tool: ManagedCliTool;
      permissionMode?: ManagedCliPermissionMode;
      repositoryId?: string;
      prompt?: string;
      autoReviewEnabled?: boolean;
      maxRetries?: number;
    }) =>
      apiFetch<{ batch: PublicOrchestrationBatch; pinned: { id: string; relPath: string } }>(
        `/local/workspaces/${encodeURIComponent(input.workspaceId)}/artifacts/dispatch-plan`,
        {
          method: "POST",
          body: JSON.stringify({
            title: input.title,
            contentKey: input.contentKey,
            markdown: input.markdown,
            tool: input.tool,
            permissionMode: input.permissionMode,
            repositoryId: input.repositoryId,
            prompt: input.prompt,
            autoReviewEnabled: input.autoReviewEnabled,
            maxRetries: input.maxRetries,
          }),
        },
      ),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-cli-runs", vars.workspaceId] });
    },
  });
}

export function useWorkspaceOrchestrations(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["workspace-orchestrations", workspaceId],
    queryFn: () =>
      apiFetch<{ items: PublicOrchestrationBatch[] }>(
        `/local/workspaces/${encodeURIComponent(workspaceId)}/orchestrations`,
      ),
    enabled: enabled && Boolean(workspaceId),
    staleTime: 6_000,
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((b) => isOrchestrationBatchActive(b)) ? 3500 : false;
    },
    retry: false,
  });
}

export function useOrchestrationBatch(batchId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["orchestration-batch", batchId],
    queryFn: () =>
      apiFetch<{ batch: PublicOrchestrationBatch }>(
        `/local/orchestrations/${encodeURIComponent(batchId)}`,
      ),
    enabled: enabled && Boolean(batchId),
    staleTime: 4_000,
    refetchInterval: (query) =>
      isOrchestrationBatchActive(query.state.data?.batch) ? 3500 : false,
    retry: false,
  });
}

export function useStartOrchestration() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      title: string;
      goal?: string;
      parentSessionId?: string;
      autoReviewPolicy?: { enabled: boolean; maxRetriesPerWorker: number };
      workers: Array<{
        taskKey?: string;
        role?: string;
        title: string;
        prompt: string;
        repositoryId?: string;
        repositoryAlias?: string;
        tool?: ManagedCliTool;
        agentId?: WorkerAgentId;
        permissionMode: ManagedCliPermissionMode;
        dependsOn?: string[];
      }>;
    }) =>
      apiFetch<{ batch: PublicOrchestrationBatch }>(
        `/local/workspaces/${encodeURIComponent(input.workspaceId)}/orchestrations`,
        {
          method: "POST",
          body: JSON.stringify({
            title: input.title,
            goal: input.goal,
            parentSessionId: input.parentSessionId,
            autoReviewPolicy: input.autoReviewPolicy,
            workers: input.workers,
          }),
        },
      ),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-cli-runs", vars.workspaceId] });
    },
  });
}

export function useResumeOrchestrationWorker() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      batchId: string;
      dispatchId: string;
      workspaceId: string;
      prompt: string;
      tool?: ManagedCliTool;
    }) =>
      apiFetch<{ batch: PublicOrchestrationBatch }>(
        `/local/orchestrations/${encodeURIComponent(input.batchId)}/workers/${encodeURIComponent(input.dispatchId)}/resume`,
        {
          method: "POST",
          body: JSON.stringify({
            prompt: input.prompt,
            ...(input.tool ? { tool: input.tool } : {}),
          }),
        },
      ),
    onSuccess: (data, vars) => {
      client.setQueryData(["orchestration-batch", vars.batchId], { batch: data.batch });
      void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-cli-runs", vars.workspaceId] });
    },
  });
}

export function useTriggerWorkerReview() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { batchId: string; dispatchId: string; workspaceId: string }) =>
      apiFetch<{ batch: PublicOrchestrationBatch }>(
        `/local/orchestrations/${encodeURIComponent(input.batchId)}/workers/${encodeURIComponent(input.dispatchId)}/review`,
        { method: "POST", body: "{}" },
      ),
    onSuccess: (data, vars) => {
      client.setQueryData(["orchestration-batch", vars.batchId], { batch: data.batch });
      void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
    },
  });
}

export function useCancelOrchestration() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { batchId: string; dispatchId?: string; workspaceId: string }) => {
      const url = input.dispatchId
        ? `/local/orchestrations/${encodeURIComponent(input.batchId)}/workers/${encodeURIComponent(input.dispatchId)}/cancel`
        : `/local/orchestrations/${encodeURIComponent(input.batchId)}/cancel`;
      return apiFetch<{ batch: PublicOrchestrationBatch }>(url, { method: "POST", body: "{}" });
    },
    onSuccess: (data, vars) => {
      client.setQueryData(["orchestration-batch", vars.batchId], { batch: data.batch });
      void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
    },
  });
}

export function useAnswerWorkerDecision() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      decisionId: string;
      answer: string;
      workspaceId?: string;
      batchId?: string;
    }) =>
      apiFetch<{ decision: WorkerDecisionRequest }>(
        `/local/orchestrations/decisions/${encodeURIComponent(input.decisionId)}/answer`,
        {
          method: "POST",
          body: JSON.stringify({ answer: input.answer, answeredBy: "user" }),
        },
      ),
    onSuccess: (_data, vars) => {
      if (vars.batchId) {
        void client.invalidateQueries({ queryKey: ["orchestration-batch", vars.batchId] });
      }
      if (vars.workspaceId) {
        void client.invalidateQueries({ queryKey: ["workspace-orchestrations", vars.workspaceId] });
        void client.invalidateQueries({ queryKey: ["workspace-artifacts", vars.workspaceId] });
      }
    },
  });
}

export async function streamOrchestrationBatch(
  batchId: string,
  handlers: {
    onSnapshot?: (batch: PublicOrchestrationBatch) => void;
    onBatchUpdated?: (batch: PublicOrchestrationBatch) => void;
    onDone?: (batch: PublicOrchestrationBatch) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`/local/orchestrations/${encodeURIComponent(batchId)}/stream`, {
    method: "GET",
    headers: { Accept: "text/event-stream" },
    signal,
  });
  if (!res.ok || !res.body) return;
  await readSseStream(res.body, (event, data) => {
    const batch = data.batch as PublicOrchestrationBatch | undefined;
    if (!batch) return;
    if (event === "snapshot") handlers.onSnapshot?.(batch);
    else if (event === "batch_updated") handlers.onBatchUpdated?.(batch);
    else if (event === "done") handlers.onDone?.(batch);
  });
}

export function useWorkerAgentCatalog(enabled = true) {
  return useQuery({
    queryKey: ["worker-agents-catalog"],
    queryFn: () => apiFetch<WorkerAgentCatalogResponse>("/local/worker-agents/catalog"),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

export function useSaveWorkerAgentOverrides() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (overrides: WorkerAgentOverrides) =>
      apiFetch<WorkerAgentCatalogResponse>("/local/worker-agents/overrides", {
        method: "PATCH",
        body: JSON.stringify({ overrides }),
      }),
    onSuccess: (data) => {
      client.setQueryData(["worker-agents-catalog"], data);
    },
  });
}
