import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiClientError, apiFetch, readSseStream } from "./client.ts";

export type AgentXRayRunKind = "chat" | "skill" | "action" | "legacy_trace";
export type AgentXRayRunStatus = "running" | "succeeded" | "failed" | "cancelled";

export type AgentXRayEventKind =
  | "run_start"
  | "context_assembled"
  | "agent_start"
  | "llm_request"
  | "llm_response"
  | "tool_execution"
  | "guardrail_event"
  | "budget_tick"
  | "subagent_lifecycle"
  | "evidence_ledger"
  | "action_execution"
  | "graph_checkpoint"
  | "reflection_eval"
  | "memory_event"
  | "run_end";

export type AgentXRaySource = {
  file: string;
  fn: string;
};

export type AgentXRayEvent = {
  seq: number;
  ts: string;
  runId: string;
  agentId: string;
  parentAgentId?: string;
  wave?: number;
  round?: number;
  durationMs?: number;
  kind: AgentXRayEventKind;
  title: string;
  source?: AgentXRaySource;
  data: Record<string, unknown>;
  deferred?: boolean;
  payloadBytes?: number;
};

export type AgentXRayRunStats = {
  llmCalls: number;
  toolCalls: number;
  guardrails: number;
  subAgents: number;
  promptTokens: number;
  completionTokens: number;
  checkpoints?: number;
  reflections?: number;
  memoryOps?: number;
};

export type AgentXRayRunSummary = {
  runId: string;
  source: "recorder" | "legacy_trace";
  kind: AgentXRayRunKind;
  sessionId: string;
  messageId?: string;
  actionCardId?: string;
  skillId?: string;
  userPrompt: string;
  model: string;
  status: AgentXRayRunStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  eventCount: number;
  totalBytes: number;
  stats: AgentXRayRunStats;
  filePath: string;
  error?: string;
};

export type AgentXRayRunDetail = {
  run: AgentXRayRunSummary;
  events: AgentXRayEvent[];
};

export type AgentXRayRunsResponse = {
  items: AgentXRayRunSummary[];
  maxRuns: number;
};

export type GraphThreadSummary = {
  threadId: string;
  graphId: string;
  status: "running" | "interrupted" | "completed" | "failed";
  latestCheckpointId: string;
  checkpointCount: number;
  lastNodeId: string;
  nextNode: string;
  updatedAt: string;
  error?: string;
};

export type AgentCheckpointsResponse = {
  items: GraphThreadSummary[];
  maxThreads: number;
};

export function useAgentCheckpoints(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["agent-xray-checkpoints"],
    queryFn: () => apiFetch<AgentCheckpointsResponse>("/local/agent/checkpoints"),
    enabled: options?.enabled ?? true,
    staleTime: 5_000,
    retry: false,
  });
}

export function agentXRayRawUrl(runId: string, download = true): string {
  return (
    "/local/agent/runs/" + encodeURIComponent(runId) + "/raw" + (download ? "" : "?download=0")
  );
}

export function useAgentXRayRuns(options?: {
  sessionId?: string;
  includeLegacy?: boolean;
  enabled?: boolean;
}) {
  const sessionId = options?.sessionId || "";
  const includeLegacy = options?.includeLegacy !== false;
  return useQuery({
    queryKey: ["agent-xray-runs", sessionId, includeLegacy],
    queryFn: () => {
      const params = new URLSearchParams();
      if (sessionId) params.set("sessionId", sessionId);
      params.set("includeLegacy", includeLegacy ? "1" : "0");
      return apiFetch<AgentXRayRunsResponse>(`/local/agent/runs?${params.toString()}`);
    },
    enabled: options?.enabled ?? true,
    staleTime: 5_000,
    retry: false,
  });
}

export function useAgentXRayRun(runId: string, options?: { enabled?: boolean; full?: boolean }) {
  const full = Boolean(options?.full);
  return useQuery({
    queryKey: ["agent-xray-run", runId, full],
    queryFn: () =>
      apiFetch<AgentXRayRunDetail>(
        "/local/agent/runs/" + encodeURIComponent(runId) + (full ? "?full=1" : ""),
      ),
    enabled: Boolean(runId) && (options?.enabled ?? true),
    staleTime: 3_000,
    retry: false,
  });
}

export async function fetchAgentXRayEvent(runId: string, seq: number): Promise<AgentXRayEvent> {
  return apiFetch<AgentXRayEvent>(
    "/local/agent/runs/" + encodeURIComponent(runId) + "/events/" + encodeURIComponent(String(seq)),
  );
}

export function useClearAgentXRayRuns() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean; deletedRuns: number }>("/local/agent/runs", {
        method: "DELETE",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["agent-xray-runs"] });
      void client.invalidateQueries({ queryKey: ["agent-xray-run"] });
    },
  });
}

export async function streamAgentXRayRun(
  runId: string,
  handlers: {
    onMeta?: (run: AgentXRayRunSummary) => void;
    onEvent?: (event: AgentXRayEvent) => void;
    onDone?: (run: AgentXRayRunSummary) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch("/local/agent/runs/" + encodeURIComponent(runId) + "/stream", {
    method: "GET",
    signal,
  });
  if (!response.ok) {
    throw new ApiClientError("连接透视台实时流失败", response.status);
  }
  if (!response.body) return;

  await readSseStream(response.body, (eventName, parsed) => {
    if (eventName === "xray_meta" && parsed.run) {
      handlers.onMeta?.(parsed.run as AgentXRayRunSummary);
    } else if (eventName === "xray_event" && parsed.event) {
      handlers.onEvent?.(parsed.event as AgentXRayEvent);
    } else if (eventName === "xray_done" && parsed.run) {
      handlers.onDone?.(parsed.run as AgentXRayRunSummary);
    }
  });
}
