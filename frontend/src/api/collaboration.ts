import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client.ts";
import type { Page } from "./types.ts";

export type HandoffStatus =
  "waiting_deploy" | "pending" | "accepted" | "changes_requested" | "completed" | "cancelled";

export type HandoffActionKind =
  "accept" | "request_changes" | "complete" | "deliver_now" | "cancel";

export type HandoffRepoRef = {
  alias: string;
  branch: string;
  target_branch: string;
  commit_sha: string;
  changed_files: string[];
  api_contracts: string[];
};

export type HandoffWikiLink = {
  title: string;
  url: string;
};

export type HandoffChecklistItem = {
  text: string;
  done: boolean;
};

export type HandoffPayload = {
  repositories: HandoffRepoRef[];
  wiki_links: HandoffWikiLink[];
  checklist: HandoffChecklistItem[];
  downstream_prompt: string;
  test_env?: Record<string, unknown>;
};

export type HandoffDeployWatchBrief = {
  id: string;
  repo_alias: string;
  environment: string;
  commit_sha: string;
  ci_status: string;
  deploy_status: string;
  overall_status: string;
  ci_summary: string;
  deploy_summary: string;
  ci_url: string;
  deploy_url: string;
};

export type AgentHandoff = {
  id: string;
  from_member: string;
  from_display_name: string;
  to_member: string;
  to_display_name: string;
  title: string;
  summary_md: string;
  payload: HandoffPayload;
  requirement_id: string | null;
  requirement_key: string;
  requirement_title: string;
  source_workspace_id: string | null;
  source_workspace_slug: string;
  target_workspace_id: string | null;
  target_workspace_slug: string;
  release_id: string | null;
  deploy_watch_id: string | null;
  deploy_watch: HandoffDeployWatchBrief | null;
  status: HandoffStatus;
  response_note: string;
  notified_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  notification_state: string;
  missing_im_handles: string[];
};

export type HandoffSummary = {
  member: string;
  inbox_pending: number;
  inbox_waiting_deploy: number;
  inbox_accepted: number;
  outbox_active: number;
};

export type AcceptAndPrepareHandoffResult = {
  handoff: AgentHandoff;
  brief: {
    path: string;
    filename: string;
    markdown: string;
    launchPrompt: string;
    updatedAt: string;
  } | null;
  mountedHere: boolean;
  chatPrefillPrompt: string;
};

export type PipelineEvent = {
  id: string;
  watch_id: string | null;
  source: string;
  stage: string;
  status: string;
  repo_alias: string;
  branch: string;
  commit_sha: string;
  summary: string;
  external_url: string;
  created_at: string;
};

export type DeployWatch = {
  id: string;
  owner: string;
  owner_display_name: string;
  repository_id: string | null;
  repo_alias: string;
  workspace_id: string | null;
  requirement_id: string | null;
  release_id: string | null;
  source_branch: string;
  target_branch: string;
  environment: string;
  commit_sha: string;
  watch_mode: string;
  ci_status: string;
  ci_summary: string;
  ci_url: string;
  deploy_status: string;
  deploy_summary: string;
  deploy_url: string;
  overall_status: string;
  notify_members: string[];
  last_checked_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
  events: PipelineEvent[];
};

export type PipelineWatchClientConfig = {
  ciMcpServerId: string;
  ciToolName: string;
  ciArgsTemplate: Record<string, string>;
  argoMcpServerId: string;
  argoToolName: string;
  argoArgsTemplate: Record<string, string>;
  wikiMcpServerId: string;
  pollIntervalSec: number;
  timeoutMinutes: number;
  autoWatchOnMergeTest: boolean;
};

export type PipelineWatchConfigPayload = {
  config: PipelineWatchClientConfig;
  webhookUrls: {
    generic: string;
    gitlab: string;
    github: string;
    argocd: string;
  };
  activeWatches: Array<{
    watchId: string;
    repoAlias: string;
    environment: string;
    startedAt: string;
    nextCheckAt: string;
    pollCount: number;
  }>;
};

export type MergeBranchResult = {
  status: "merged" | "conflict";
  source: string;
  target: string;
  commit: string;
  conflicts?: string[];
  deployWatch?: DeployWatch;
};

export function useHandoffs(params?: {
  box?: "inbox" | "outbox" | "mine" | "all";
  member?: string;
  status?: string;
  workspaceId?: string;
  requirementId?: string;
  enabled?: boolean;
}) {
  const box = params?.box || "inbox";
  const member = (params?.member || "").trim();
  const status = (params?.status || "").trim();
  const workspaceId = (params?.workspaceId || "").trim();
  const requirementId = (params?.requirementId || "").trim();
  return useQuery({
    queryKey: ["handoffs", box, member, status, workspaceId, requirementId],
    queryFn: () => {
      const qs = new URLSearchParams({ box, page: "1", page_size: "50" });
      if (member) qs.set("member", member);
      if (status) qs.set("status", status);
      if (workspaceId) qs.set("workspace_id", workspaceId);
      if (requirementId) qs.set("requirement_id", requirementId);
      return apiFetch<Page<AgentHandoff>>(`/api/handoffs?${qs.toString()}`);
    },
    enabled: params?.enabled ?? true,
    staleTime: 10_000,
  });
}

export function useHandoffSummary(enabled = true) {
  return useQuery({
    queryKey: ["handoff-summary"],
    queryFn: () => apiFetch<HandoffSummary>("/api/handoffs/summary"),
    enabled,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useCreateHandoff() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      to_member: string;
      title: string;
      summary_md?: string;
      payload?: Partial<HandoffPayload>;
      requirement_id?: string | null;
      source_workspace_id?: string | null;
      target_workspace_id?: string | null;
      deploy_watch_id?: string | null;
      wait_for_deploy?: boolean;
      notify_group?: boolean;
    }) =>
      apiFetch<AgentHandoff>("/api/handoffs", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
    },
  });
}

export function useHandoffAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      handoffId: string;
      action: HandoffActionKind;
      note?: string;
      target_workspace_id?: string | null;
      notify_group?: boolean;
    }) => {
      const { handoffId, ...body } = input;
      return apiFetch<AgentHandoff>(`/api/handoffs/${encodeURIComponent(handoffId)}/action`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
    },
  });
}

export function useAcceptAndPrepareHandoff() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      handoffId: string;
      targetWorkspaceId?: string;
      note?: string;
      notifyGroup?: boolean;
    }) =>
      apiFetch<AcceptAndPrepareHandoffResult>(
        `/local/handoffs/${encodeURIComponent(input.handoffId)}/accept-and-prepare`,
        {
          method: "POST",
          body: JSON.stringify({
            targetWorkspaceId: input.targetWorkspaceId || undefined,
            note: input.note || "",
            notifyGroup: input.notifyGroup ?? true,
          }),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
    },
  });
}

export function useDeployWatches(params?: {
  repoAlias?: string;
  environment?: string;
  workspaceId?: string;
  status?: string;
  enabled?: boolean;
}) {
  const repoAlias = (params?.repoAlias || "").trim();
  const environment = (params?.environment || "").trim();
  const workspaceId = (params?.workspaceId || "").trim();
  const status = (params?.status || "").trim();
  return useQuery({
    queryKey: ["deploy-watches", repoAlias, environment, workspaceId, status],
    queryFn: () => {
      const qs = new URLSearchParams({ page: "1", page_size: "30" });
      if (repoAlias) qs.set("repo_alias", repoAlias);
      if (environment) qs.set("environment", environment);
      if (workspaceId) qs.set("workspace_id", workspaceId);
      if (status) qs.set("status", status);
      return apiFetch<Page<DeployWatch>>(`/api/pipelines/watches?${qs.toString()}`);
    },
    enabled: params?.enabled ?? true,
    staleTime: 6_000,
    refetchInterval: (query) => {
      const hasWatching = (query.state.data?.items ?? []).some(
        (item) => item.overall_status === "watching",
      );
      return hasWatching ? 6_000 : false;
    },
  });
}

export function usePipelineWatchConfig() {
  return useQuery({
    queryKey: ["pipeline-watch-config"],
    queryFn: () => apiFetch<PipelineWatchConfigPayload>("/local/pipeline-watch/config"),
    staleTime: 15_000,
  });
}

export function useSavePipelineWatchConfig() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<PipelineWatchClientConfig>) =>
      apiFetch<PipelineWatchConfigPayload>("/local/pipeline-watch/config", {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: (data) => {
      client.setQueryData(["pipeline-watch-config"], data);
    },
  });
}

export function useStartDeployWatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      repository_id?: string | null;
      repo_alias?: string;
      workspace_id?: string | null;
      requirement_id?: string | null;
      source_branch?: string;
      target_branch?: string;
      environment?: string;
      commit_sha?: string;
      track_ci?: boolean;
      track_deploy?: boolean;
      notify_members?: string[];
    }) =>
      apiFetch<DeployWatch>("/local/pipeline-watch/start", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["pipeline-watch-config"] });
    },
  });
}

export function useProbeDeployWatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (watchId: string) =>
      apiFetch<DeployWatch>(`/local/pipeline-watch/${encodeURIComponent(watchId)}/probe`, {
        method: "POST",
        body: "{}",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
    },
  });
}

export function useStopDeployWatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (watchId: string) =>
      apiFetch<DeployWatch>(`/local/pipeline-watch/${encodeURIComponent(watchId)}/stop`, {
        method: "POST",
        body: "{}",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["pipeline-watch-config"] });
    },
  });
}

export function useSendTeamReminder() {
  return useMutation({
    mutationFn: (body: {
      target_members: string[];
      title?: string;
      content: string;
      confirm_repeat?: boolean;
    }) =>
      apiFetch<{
        state: string;
        message: string;
        platform: string;
        mentioned_members: string[];
        missing_im_handles: string[];
      }>("/api/notifications/team/remind", {
        method: "POST",
        body: JSON.stringify(body),
      }),
  });
}

export function useMergeWorkspaceBranch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      repositoryId: string;
      target: "test" | "staging";
      branch?: string;
      autoWatch?: boolean;
    }) =>
      apiFetch<MergeBranchResult>(
        `/local/workspaces/${encodeURIComponent(input.workspaceId)}/repositories/${encodeURIComponent(input.repositoryId)}/merge`,
        {
          method: "POST",
          body: JSON.stringify({
            target: input.target,
            ...(input.branch ? { branch: input.branch } : {}),
            autoWatch: input.autoWatch ?? true,
          }),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["pipeline-watch-config"] });
      void client.invalidateQueries({ queryKey: ["mount-commits"] });
    },
  });
}
