import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiClientError, apiFetch } from "./client.ts";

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

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  function dispatch(rawBlock: string) {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
    } catch {
      return;
    }
    if (eventName === "xray_meta" && parsed.run) {
      handlers.onMeta?.(parsed.run as AgentXRayRunSummary);
    } else if (eventName === "xray_event" && parsed.event) {
      handlers.onEvent?.(parsed.event as AgentXRayEvent);
    } else if (eventName === "xray_done" && parsed.run) {
      handlers.onDone?.(parsed.run as AgentXRayRunSummary);
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep = buffer.indexOf("\n\n");
    while (sep >= 0) {
      dispatch(buffer.slice(0, sep));
      buffer = buffer.slice(sep + 2);
      sep = buffer.indexOf("\n\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) dispatch(buffer.trim());
}
