import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clearLastActiveSession, clearSessionRunning } from "../lib/chat-draft-store.ts";
import {
  dispatchClientUiEffects,
  extractClientUiEffects,
  type ClientUiEffect,
} from "../lib/client-effects.ts";
import { ApiClientError, apiFetch, readSseStream } from "./client.ts";
import type { ManagedCliPermissionMode } from "./local.ts";
import type { Page } from "./types.ts";
import type { WorkerAgentId } from "./workspace-artifacts.ts";

export type ChatWorkerRoutingPayload = {
  agents: WorkerAgentId[];
  permission_mode?: ManagedCliPermissionMode;
  auto_dispatch?: boolean;
};

export type ChatPageContextPayload = {
  path?: string;
  workspace_id?: string;
  requirement_id?: string;
  release_id?: string;
  repository_id?: string;
};

export type ChatMention = {
  type: "requirement" | "repository" | "workspace" | "release" | "member";
  id: string;
  label: string;
};

export type ChatAttachment = {
  id: string;
  session_id?: string | null;
  message_id?: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  vision_summary?: string;
  vision_model?: string;
  vision_analyzed_at?: string | null;
  url: string;
  created_at?: string;
};

export type ChatSubAgentMeta = {
  sub_agent_id: string;
  source: "skill" | "cli_worker";
  engine: string;
  target?: string;
  run_id?: string;
  batch_id?: string;
  dispatch_id?: string;
  stats?: {
    tool_calls: number;
    sub_workers?: number;
  };
  artifact_preview?: string;
};

export type ChatStep = {
  id: string;
  kind: "thinking" | "tool" | "mcp" | "sub_agent";
  title: string;
  subtitle: string;
  tool_name?: string;
  server_name?: string;
  duration_ms: number;
  status: "running" | "completed" | "error";
  summary: string;
  detail: string;
  sub_agent?: ChatSubAgentMeta;
};

export type SingleActionIntent =
  | "create_requirement"
  | "create_workspace"
  | "schedule_requirement"
  | "create_repository"
  | "delete_requirement"
  | "delete_workspace"
  | "update_requirement"
  | "update_workspace"
  | "update_release"
  | "update_repository"
  | "save_repo_summary"
  | "save_push_plan"
  | "open_workspace_tool"
  | "dispatch_workers"
  | "archive_release"
  | "send_notification"
  | "manage_repository_group"
  | "call_mcp_tool"
  | "upsert_mcp_server"
  | "system_upgrade"
  | "configure_user"
  | "create_handoff"
  | "send_team_reminder"
  | "start_deploy_watch"
  | "system_control";

export type TaskPlanItemStatus =
  "pending" | "waiting_confirm" | "running" | "succeeded" | "partial_failed" | "failed" | "skipped";

export type TaskPlanItem = {
  id: string;
  intent: SingleActionIntent;
  title: string;
  depends_on: string[];
  enabled?: boolean;
  requires_confirm?: boolean;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  status: TaskPlanItemStatus;
  result: Record<string, unknown>;
  error_message: string;
};

export type TaskPlanResultLink = {
  href: string;
  label: string;
  task_id?: string;
};

export type ChatActionCard = {
  id: string;
  session_id: string;
  message_id: string;
  intent: "task_plan" | SingleActionIntent;
  title: string;
  status: "pending" | "executing" | "succeeded" | "partial_failed" | "failed" | "cancelled";
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  result: Record<string, unknown>;
  error_message: string;
  created_at: string;
  updated_at: string;
};

export type ChatMessage = {
  id: string;
  session_id: string;
  seq: number;
  role: "user" | "assistant";
  content_md: string;
  mentions: ChatMention[];
  steps: ChatStep[];
  status: "completed" | "streaming" | "error";
  error_message: string;
  action_cards: ChatActionCard[];
  attachments?: ChatAttachment[];
  created_at: string;
  updated_at: string;
};

export type TopicEntityType = "workspace" | "requirement" | "release" | "repository";
export type TopicRelationKind = "mentioned" | "artifact" | "manual";
export type TopicDigestStatus = "fresh" | "stale" | "missing";
export type ChatLifecycleState = "active" | "settled";
export type ChatLifecycleScope = "active" | "settled" | "all";
export type ChatSettledReason = "" | "manual_archived" | "entity_completed" | "inactive_decay";

export type ChatSessionPage = Page<ChatSessionSummary> & {
  active_count?: number;
  settled_count?: number;
};

export type ChatSessionLink = {
  id: string;
  session_id: string;
  entity_type: TopicEntityType;
  entity_id: string;
  entity_label: string;
  relation_kind: TopicRelationKind;
  source: string;
  updated_at: string;
};

export type ChatSessionSummary = {
  id: string;
  title: string;
  pinned: boolean;
  archived_at?: string | null;
  lifecycle_state?: ChatLifecycleState;
  settled_reason?: ChatSettledReason;
  last_message_at: string | null;
  summary_md?: string;
  summary_upto_seq?: number;
  compacted_at?: string | null;
  links?: ChatSessionLink[];
  created_at: string;
  updated_at: string;
};

export type ChatTopicSummary = {
  entity_type: TopicEntityType;
  entity_id: string;
  entity_label: string;
  session_count: number;
  active_session_count?: number;
  settled_session_count?: number;
  lifecycle_state?: ChatLifecycleState;
  is_entity_completed?: boolean;
  last_message_at: string | null;
  digest_status: TopicDigestStatus;
  digest_preview: string;
  source_fingerprint: string;
  generated_by: string;
  generated_at: string | null;
  sessions: ChatSessionSummary[];
};

export type ChatTopicList = {
  items: ChatTopicSummary[];
  unlinked_count: number;
  unlinked_active_count?: number;
  unlinked_settled_count?: number;
  total_topics: number;
  active_topic_count?: number;
  settled_topic_count?: number;
};

export type ChatTopicSourceSession = {
  session_id: string;
  title: string;
  relation_kind: TopicRelationKind;
  last_message_at: string | null;
  summary_md: string;
  recent_messages: string[];
  action_summaries: string[];
  other_entities: string[];
};

export type ChatTopicDetail = {
  entity_type: TopicEntityType;
  entity_id: string;
  entity_label: string;
  session_count: number;
  digest_status: TopicDigestStatus;
  digest_md: string;
  source_session_count: number;
  source_fingerprint: string;
  generated_by: string;
  generated_at: string | null;
  sessions: ChatSessionSummary[];
  source_sessions: ChatTopicSourceSession[];
};

export type BackfillChatLinksResponse = {
  sessions_scanned: number;
  links_changed: number;
};

export type ChatSessionDetail = ChatSessionSummary & {
  messages: ChatMessage[];
};

export type ChatTurnUsage = {
  last_prompt_tokens?: number;
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  rounds: number;
  recorded_at?: string;
};

export type AgentContextToolMeta = {
  name: string;
  label: string;
  category?: string;
  server_name?: string;
  kind: "tool" | "mcp";
  tokens: number;
  chars: number;
};

export type AgentSkillSummary = {
  id: string;
  name: string;
  description: string;
  mode: "isolated" | "inline";
  explicitOnly?: boolean;
  longRunning: boolean;
  targetEntity: "release" | "repository" | "workspace" | "requirement" | "none";
  tools: string[];
  triggers: string[];
  source: "builtin" | "user";
  promptTokens: number;
};

export type AgentContextSkillMeta = {
  id: string;
  name: string;
  description: string;
  mode: "isolated" | "inline";
  long_running: boolean;
  target_entity: string;
  source: "builtin" | "user";
  tokens: number;
  active: boolean;
};

export type AgentContextMeta = {
  model: string;
  context_limit: number;
  context_limit_source: "known_model" | "default";
  history_window_messages: number;
  system_prompt: {
    tokens: number;
    chars: number;
    preview: string;
  };
  rules: {
    tokens: number;
    chars: number;
    count: number;
    preview: string;
  };
  skills?: {
    tokens: number;
    index_tokens: number;
    active_tokens: number;
    count: number;
    items: AgentContextSkillMeta[];
  };
  tools: {
    tokens: number;
    count: number;
    items: AgentContextToolMeta[];
  };
  mcp_tools: {
    tokens: number;
    count: number;
    items: AgentContextToolMeta[];
  };
  compaction?: {
    summary_md: string;
    summary_upto_seq: number;
    compacted_at: string | null;
    tokens: number;
  } | null;
  routed_models?: Record<
    string,
    { profile_id: string; profile_name: string; model: string; explicit?: boolean }
  >;
  vision_hint?: { likely_text_only: boolean; model: string } | null;
  last_turn_usage: ChatTurnUsage | null;
};

export function useCompactChatSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) =>
      apiFetch<{
        compacted: boolean;
        reason?: string;
        summary_md: string;
        summary_upto_seq: number;
        compacted_at: string | null;
        folded_count: number;
        saved_tokens: number;
        model?: string;
        used_fallback?: boolean;
      }>(`/local/agent/sessions/${encodeURIComponent(sessionId)}/compact`, {
        method: "POST",
        body: "{}",
      }),
    onSuccess: (_data, sessionId) => {
      void client.invalidateQueries({ queryKey: ["chat-session", sessionId] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta", sessionId] });
    },
  });
}

export type ActiveChatSession = {
  sessionId: string;
  runId?: string;
  kind: "chat" | "skill";
  skillId?: string;
  startedAt: string;
};

export function useActiveChatSessions(hasLocalRunning = false) {
  return useQuery({
    queryKey: ["agent-active-sessions"],
    queryFn: async (): Promise<{ items: ActiveChatSession[] }> => {
      const data = await apiFetch<{ items?: unknown }>("/local/agent/active-sessions");
      const raw = Array.isArray(data?.items) ? data.items : [];
      const items: ActiveChatSession[] = raw
        .filter(
          (item): item is ActiveChatSession =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as ActiveChatSession).sessionId === "string" &&
            (item as ActiveChatSession).sessionId.trim().length > 0 &&
            ((item as ActiveChatSession).kind === "chat" ||
              (item as ActiveChatSession).kind === "skill"),
        )
        .map((item) => ({
          sessionId: item.sessionId,
          ...(typeof item.runId === "string" && item.runId.trim() ? { runId: item.runId } : {}),
          kind: item.kind,
          ...(typeof item.skillId === "string" && item.skillId ? { skillId: item.skillId } : {}),
          startedAt: item.startedAt,
        }));
      return { items };
    },
    staleTime: 2_000,
    refetchOnMount: "always",
    refetchInterval: (query) => {
      const remoteActive = (query.state.data?.items?.length ?? 0) > 0;
      return hasLocalRunning || remoteActive ? 3_000 : 12_000;
    },
    retry: false,
  });
}

export function useAgentSkills(enabled = true) {
  return useQuery({
    queryKey: ["agent-skills"],
    queryFn: () => apiFetch<{ items: AgentSkillSummary[] }>("/local/skills"),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

export function useAgentContextMeta(sessionId = "") {
  return useQuery({
    queryKey: ["agent-context-meta", sessionId],
    queryFn: () =>
      apiFetch<AgentContextMeta>(
        "/local/agent/context-meta" +
          (sessionId ? "?sessionId=" + encodeURIComponent(sessionId) : ""),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function useChatSessions(
  query = "",
  filter?: {
    entityType?: TopicEntityType;
    entityId?: string;
    unlinked?: boolean;
    scope?: ChatLifecycleScope;
  },
) {
  const trimmed = query.trim();
  const entityType = filter?.entityType || "";
  const entityId = filter?.entityId || "";
  const unlinked = Boolean(filter?.unlinked);
  const scope: ChatLifecycleScope = filter?.scope || "all";
  const params = new URLSearchParams({ page_size: "50", scope });
  if (trimmed) params.set("q", trimmed);
  if (unlinked) {
    params.set("unlinked", "true");
  } else if (entityType) {
    params.set("entity_type", entityType);
    if (entityId) params.set("entity_id", entityId);
  }
  return useQuery({
    queryKey: ["chat-sessions", trimmed, entityType, entityId, unlinked, scope],
    queryFn: () => apiFetch<ChatSessionPage>("/api/chats?" + params.toString()),
    staleTime: 10_000,
  });
}

export function useChatTopics(
  entityType?: TopicEntityType,
  enabled = true,
  scope: ChatLifecycleScope = "active",
) {
  const params = new URLSearchParams({ scope });
  if (entityType) params.set("entity_type", entityType);
  const qs = params.toString();
  return useQuery({
    queryKey: ["chat-topics", entityType || "all", scope],
    queryFn: () => apiFetch<ChatTopicList>("/api/chats/topics" + (qs ? "?" + qs : "")),
    enabled,
    staleTime: 10_000,
  });
}

export function useArchiveChatSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      apiFetch<ChatSessionSummary>("/api/chats/" + encodeURIComponent(id), {
        method: "PATCH",
        body: JSON.stringify({ archived }),
      }),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["chat-topics"] });
      void client.invalidateQueries({ queryKey: ["chat-session", vars.id] });
    },
  });
}

export function useChatTopicDetail(
  entityType: TopicEntityType | "",
  entityId: string,
  enabled = true,
) {
  return useQuery({
    queryKey: ["chat-topic-detail", entityType, entityId],
    queryFn: () =>
      apiFetch<ChatTopicDetail>(
        `/api/chats/topics/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`,
      ),
    enabled: Boolean(enabled && entityType && entityId),
    staleTime: 10_000,
  });
}

export function useGenerateChatTopicDigest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ entityType, entityId }: { entityType: TopicEntityType; entityId: string }) =>
      apiFetch<ChatTopicDetail>(
        `/local/agent/topics/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}/digest`,
        { method: "POST" },
      ),
    onSuccess: (data) => {
      client.setQueryData(["chat-topic-detail", data.entity_type, data.entity_id], data);
      void client.invalidateQueries({ queryKey: ["chat-topics"] });
    },
  });
}

export function useBackfillChatLinks() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<BackfillChatLinksResponse>("/api/chats/links/backfill", { method: "POST" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["chat-topics"] });
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
    },
  });
}

export function useDeleteChatSessionLink() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      sessionId,
      entityType,
      entityId,
    }: {
      sessionId: string;
      entityType: TopicEntityType;
      entityId: string;
    }) =>
      apiFetch<void>(
        `/api/chats/${encodeURIComponent(sessionId)}/links/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`,
        { method: "DELETE" },
      ),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["chat-topics"] });
      void client.invalidateQueries({
        queryKey: ["chat-topic-detail", vars.entityType, vars.entityId],
      });
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["chat-session", vars.sessionId] });
    },
  });
}

export function useChatSession(sessionId: string) {
  return useQuery({
    queryKey: ["chat-session", sessionId],
    queryFn: () => apiFetch<ChatSessionDetail>("/api/chats/" + encodeURIComponent(sessionId)),
    enabled: Boolean(sessionId),
    staleTime: 5_000,
  });
}

export function useCreateChatSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (title: string = "新对话") =>
      apiFetch<ChatSessionSummary>("/api/chats", {
        method: "POST",
        body: JSON.stringify({ title }),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["chat-sessions"] }),
  });
}

export function useRenameChatSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title, pinned }: { id: string; title?: string; pinned?: boolean }) =>
      apiFetch<ChatSessionSummary>("/api/chats/" + encodeURIComponent(id), {
        method: "PATCH",
        body: JSON.stringify({ title, pinned }),
      }),
    onSuccess: (_data, vars) => {
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["chat-session", vars.id] });
    },
  });
}

export function useDeleteChatSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await cancelAgentTurn(id).catch(() => undefined);
      await apiFetch<void>("/api/chats/" + encodeURIComponent(id), { method: "DELETE" });
    },
    onSuccess: (_data, id) => {
      clearSessionRunning(id);
      clearLastActiveSession(id);
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["agent-active-sessions"] });
      void client.removeQueries({ queryKey: ["chat-session", id] });
    },
  });
}

export function useExecuteActionCard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      cardId,
      payload,
      retryMaterialize,
      retryClone,
      retryDeleteDefinition,
      retryApply,
      confirmedTaskId,
      retryTaskId,
    }: {
      cardId: string;
      payload?: Record<string, unknown>;
      retryMaterialize?: boolean;
      retryClone?: boolean;
      retryDeleteDefinition?: boolean;
      retryApply?: boolean;
      confirmedTaskId?: string;
      retryTaskId?: string;
    }) =>
      apiFetch<ChatActionCard>("/local/agent/actions/" + encodeURIComponent(cardId) + "/execute", {
        method: "POST",
        body: JSON.stringify({
          payload,
          retryMaterialize,
          retryClone,
          retryDeleteDefinition,
          retryApply,
          confirmedTaskId,
          retryTaskId,
        }),
      }),
    onSuccess: (card) => {
      const identityShifted =
        (card.intent === "configure_user" || card.intent === "system_control") &&
        Boolean(card.result?.member_changed || card.result?.origin_changed);
      if (identityShifted) {
        client.setQueryData<ChatSessionDetail | undefined>(
          ["chat-session", card.session_id],
          (prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              messages: prev.messages.map((msg) => ({
                ...msg,
                action_cards: (msg.action_cards ?? []).map((existing) =>
                  existing.id === card.id ? card : existing,
                ),
              })),
            };
          },
        );
      } else {
        void client.invalidateQueries({ queryKey: ["chat-session", card.session_id] });
      }
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["local-team"] });
      void client.invalidateQueries({ queryKey: ["members"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
      void client.invalidateQueries({ queryKey: ["agent-skills"] });
      void client.invalidateQueries({ queryKey: ["skill-catalog"] });
      void client.invalidateQueries({ queryKey: ["agent-tools-catalog"] });
      void client.invalidateQueries({ queryKey: ["mcp-servers"] });
      void client.invalidateQueries({ queryKey: ["version-numbering"] });
      void client.invalidateQueries({ queryKey: ["system-update-status"] });
      void client.invalidateQueries({ queryKey: ["agent-memories"] });
      void client.invalidateQueries({ queryKey: ["requirements"] });
      void client.invalidateQueries({ queryKey: ["workspaces"] });
      void client.invalidateQueries({ queryKey: ["workspace-folders"] });
      void client.invalidateQueries({ queryKey: ["releases"] });
      void client.invalidateQueries({ queryKey: ["repositories"] });
      void client.invalidateQueries({ queryKey: ["repository-groups"] });
      void client.invalidateQueries({ queryKey: ["reviews"] });
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["pipeline-watch-config"] });
      void client.invalidateQueries({ queryKey: ["archive-requirements"] });
      void client.invalidateQueries({ queryKey: ["archive-workspaces"] });
      void client.invalidateQueries({ queryKey: ["local-mounts"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["discovered-workspaces"] });
      void client.invalidateQueries({ queryKey: ["agent-xray-runs"] });
      void client.invalidateQueries({ queryKey: ["agent-xray-run"] });
      void client.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
      const clientEffects = extractClientUiEffects(card.result?.client_effects);
      if (clientEffects.length > 0) {
        dispatchClientUiEffects(clientEffects, { queryClient: client });
      }
    },
  });
}

export function useCancelActionCard() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (cardId: string) =>
      apiFetch<ChatActionCard>("/local/agent/actions/" + encodeURIComponent(cardId) + "/cancel", {
        method: "POST",
      }),
    onSuccess: (card) => {
      void client.invalidateQueries({ queryKey: ["chat-session", card.session_id] });
      void client.invalidateQueries({ queryKey: ["agent-xray-checkpoints"] });
    },
  });
}

export type TurnStreamProposal = {
  intent: ChatActionCard["intent"];
  title: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
};

export type TurnStreamSnapshot = {
  sessionId: string;
  runId: string;
  kind: "chat" | "skill";
  skillId?: string;
  startedAt: string;
  isResume: boolean;
  userMessageId?: string;
  userContent: string;
  userMentions: ChatMention[];
  userAttachments?: ChatAttachment[];
  title?: string;
  assistantContent: string;
  steps: ChatStep[];
  pendingProposals: TurnStreamProposal[];
  uiEffects?: ClientUiEffect[];
  usage?: ChatTurnUsage | null;
  skillJob?: { jobId: string; skillId: string; longRunning: boolean } | null;
  error: string;
  seq: number;
};

export type StreamTurnHandlers = {
  onSnapshot?: (snapshot: TurnStreamSnapshot) => void;
  onTitleUpdated?: (title: string) => void;
  onXRayRun?: (runId: string, userMessageId?: string) => void;
  onStepStart?: (step: ChatStep) => void;
  onStepUpdate?: (step: ChatStep) => void;
  onStepDone?: (step: ChatStep) => void;
  onTextDelta?: (delta: string) => void;
  onActionCard?: (proposal: {
    intent: ChatActionCard["intent"];
    title: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
  }) => void;
  onUiEffect?: (effect: ClientUiEffect) => void;
  onUsage?: (usage: ChatTurnUsage) => void;
  onCompaction?: (info: {
    summary_md: string;
    summary_upto_seq: number;
    folded_count: number;
    saved_tokens: number;
  }) => void;
  onSkillJob?: (job: { jobId: string; skillId: string; longRunning: boolean }) => void;
  onCheckpoint?: (info: {
    threadId: string;
    checkpointId: string;
    status: "interrupted" | "resumed" | "completed";
    pendingApprovals?: number;
  }) => void;
  onPersisted?: (message: ChatMessage, title?: string) => void;
  onDone?: (info: { status?: string; threadId?: string; checkpointId?: string }) => void;
  onError?: (message: string) => void;
};

async function consumeAgentTurnSse(
  response: Response,
  handlers: StreamTurnHandlers,
  fallbackError: string,
): Promise<void> {
  if (!response.ok) {
    let payload: { message?: string; code?: string } = {};
    try {
      payload = (await response.json()) as { message?: string; code?: string };
    } catch {
      // ignore non-json
    }
    throw new ApiClientError(payload.message || fallbackError, response.status, payload.code);
  }
  if (!response.body) throw new ApiClientError("未收到流式响应体", 500);

  await readSseStream(response.body, (eventName, parsed) => {
    if (
      eventName === "snapshot" &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.runId === "string"
    ) {
      handlers.onSnapshot?.(parsed as unknown as TurnStreamSnapshot);
    } else if (eventName === "title_updated" && typeof parsed.title === "string") {
      handlers.onTitleUpdated?.(parsed.title);
    } else if (eventName === "xray_run" && typeof parsed.runId === "string") {
      handlers.onXRayRun?.(
        parsed.runId,
        typeof parsed.userMessageId === "string" ? parsed.userMessageId : undefined,
      );
    } else if (eventName === "step_start" && parsed.step) {
      handlers.onStepStart?.(parsed.step as ChatStep);
    } else if (eventName === "step_update" && parsed.step) {
      handlers.onStepUpdate?.(parsed.step as ChatStep);
    } else if (eventName === "step_done" && parsed.step) {
      handlers.onStepDone?.(parsed.step as ChatStep);
    } else if (eventName === "text_delta" && typeof parsed.delta === "string") {
      handlers.onTextDelta?.(parsed.delta);
    } else if (eventName === "action_card" && parsed.proposal) {
      handlers.onActionCard?.(
        parsed.proposal as {
          intent: ChatActionCard["intent"];
          title: string;
          payload: Record<string, unknown>;
          preview: Record<string, unknown>;
        },
      );
    } else if (eventName === "ui_effect" && parsed.effect) {
      handlers.onUiEffect?.(parsed.effect as ClientUiEffect);
    } else if (eventName === "usage" && parsed.usage) {
      handlers.onUsage?.(parsed.usage as ChatTurnUsage);
    } else if (eventName === "compaction") {
      handlers.onCompaction?.({
        summary_md: String(parsed.summary_md || ""),
        summary_upto_seq: Number(parsed.summary_upto_seq || 0),
        folded_count: Number(parsed.folded_count || 0),
        saved_tokens: Number(parsed.saved_tokens || 0),
      });
    } else if (eventName === "skill_job" && typeof parsed.jobId === "string") {
      handlers.onSkillJob?.({
        jobId: parsed.jobId,
        skillId: String(parsed.skillId || ""),
        longRunning: Boolean(parsed.longRunning),
      });
    } else if (eventName === "checkpoint" && typeof parsed.threadId === "string") {
      handlers.onCheckpoint?.({
        threadId: parsed.threadId,
        checkpointId: String(parsed.checkpointId || ""),
        status:
          parsed.status === "completed" || parsed.status === "resumed"
            ? parsed.status
            : "interrupted",
        ...(typeof parsed.pendingApprovals === "number"
          ? { pendingApprovals: parsed.pendingApprovals }
          : {}),
      });
    } else if (eventName === "persisted" && parsed.message) {
      handlers.onPersisted?.(
        parsed.message as ChatMessage,
        typeof parsed.title === "string" ? parsed.title : undefined,
      );
    } else if (eventName === "done") {
      handlers.onDone?.({
        ...(typeof parsed.status === "string" ? { status: parsed.status } : {}),
        ...(typeof parsed.threadId === "string" ? { threadId: parsed.threadId } : {}),
        ...(typeof parsed.checkpointId === "string" ? { checkpointId: parsed.checkpointId } : {}),
      });
    } else if (eventName === "error" && typeof parsed.message === "string") {
      handlers.onError?.(parsed.message);
    }
  });
}

export async function uploadChatAttachment(
  file: Blob,
  options: { filename: string; mimeType?: string; sessionId?: string; signal?: AbortSignal },
): Promise<ChatAttachment> {
  const params = new URLSearchParams();
  if (options.filename.trim()) params.set("filename", options.filename.trim());
  if (options.sessionId?.trim()) params.set("session_id", options.sessionId.trim());
  const qs = params.toString();
  const response = await fetch(`/api/chats/attachments${qs ? `?${qs}` : ""}`, {
    method: "POST",
    headers: {
      "Content-Type": options.mimeType || file.type || "image/png",
    },
    body: file,
    signal: options.signal,
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    const body = typeof payload === "object" && payload ? payload : {};
    const message =
      (body as { message?: string; error?: string }).message ||
      (body as { error?: string }).error ||
      (typeof payload === "string" && payload.trim()
        ? payload.trim().slice(0, 140)
        : `上传图片失败（HTTP ${response.status}）`);
    throw new ApiClientError(message, response.status, (body as { code?: string }).code);
  }
  return payload as ChatAttachment;
}

export async function deleteChatAttachment(attachmentId: string): Promise<void> {
  await apiFetch<void>(`/api/chats/attachments/${encodeURIComponent(attachmentId)}`, {
    method: "DELETE",
  });
}

export async function streamAgentTurn(
  sessionId: string,
  body: {
    content: string;
    mentions: ChatMention[];
    attachment_ids?: string[];
    skill?: { id: string } | null;
    auto_title?: boolean;
    worker_routing?: ChatWorkerRoutingPayload | null;
    page_context?: ChatPageContextPayload | null;
  },
  handlers: StreamTurnHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    "/local/agent/sessions/" + encodeURIComponent(sessionId) + "/turns",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
  await consumeAgentTurnSse(response, handlers, "发送对话失败");
}

export async function streamResumeAgentTurn(
  sessionId: string,
  body: { threadId: string; cardId?: string },
  handlers: StreamTurnHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    "/local/agent/sessions/" + encodeURIComponent(sessionId) + "/resume",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
  await consumeAgentTurnSse(response, handlers, "恢复断点继续执行失败");
}

export async function attachAgentTurnStream(
  sessionId: string,
  handlers: StreamTurnHandlers,
  signal?: AbortSignal,
): Promise<"attached" | "not_active" | "unsupported"> {
  const response = await fetch(
    "/local/agent/sessions/" + encodeURIComponent(sessionId) + "/stream",
    { signal },
  );
  if (response.status === 404) return "not_active";
  if (!response.ok) {
    let payload: { message?: string; code?: string } = {};
    try {
      payload = (await response.json()) as { message?: string; code?: string };
    } catch {
      // ignore non-json
    }
    throw new ApiClientError(
      payload.message || "重新连接对话流失败",
      response.status,
      payload.code,
    );
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) return "unsupported";
  await consumeAgentTurnSse(response, handlers, "重新连接对话流失败");
  return "attached";
}

export async function startAgentTurnDetached(
  sessionId: string,
  body: {
    content: string;
    mentions: ChatMention[];
    attachment_ids?: string[];
    skill?: { id: string } | null;
    auto_title?: boolean;
    worker_routing?: ChatWorkerRoutingPayload | null;
    page_context?: ChatPageContextPayload | null;
  },
  handlers?: Pick<
    StreamTurnHandlers,
    "onTitleUpdated" | "onPersisted" | "onDone" | "onError" | "onUiEffect"
  >,
): Promise<void> {
  const response = await fetch(
    "/local/agent/sessions/" + encodeURIComponent(sessionId) + "/turns",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!handlers) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const contentType = response.headers?.get?.("content-type") || "";
  if (response.ok && contentType.includes("text/event-stream") && response.body) {
    await consumeAgentTurnSse(response, handlers, "后台对话执行失败");
    return;
  }
  if (!response.ok) {
    let message = `发送对话失败（HTTP ${response.status}）`;
    try {
      const parsed = (await response.json()) as { message?: string };
      if (parsed?.message) message = parsed.message;
    } catch {
      // keep fallback
    }
    handlers.onError?.(message);
    return;
  }
  handlers.onDone?.({});
}

export async function cancelAgentTurn(
  sessionId: string,
): Promise<{ cancelled: boolean; sessionId: string }> {
  return apiFetch<{ cancelled: boolean; sessionId: string }>(
    "/local/agent/sessions/" + encodeURIComponent(sessionId) + "/cancel",
    { method: "POST", body: "{}" },
  );
}
