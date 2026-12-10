import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client.ts";

export type LocalSettings = {
  root: string;
  git?: string;
  gitVersion?: string;
  gitReady?: boolean;
  mountedWorkspaceCount?: number;
  tools?: Record<string, string>;
  paths?: { workspaces?: string; reports?: string };
  ai?: { baseUrl: string; model: string; apiKeySet: boolean };
};

export type AgentSession = {
  id: string;
  title: string;
  tool: string;
  status?: string;
  updatedAt?: string;
  target?: string;
};

export function useLocalMounts() {
  return useQuery({
    queryKey: ["local-mounts"],
    queryFn: () =>
      apiFetch<{ items: Array<{ workspaceId: string; directory: string; workspaceFile: string }> }>(
        "/local/mounts",
      ),
    staleTime: 15_000,
  });
}

export function isWorkspaceMounted(
  workspaceId: string,
  mounts?: Array<{ workspaceId: string }>,
): boolean {
  return Boolean(mounts?.some((mount) => mount.workspaceId === workspaceId));
}

export function effectiveWorkspaceKind(
  workspace: { id: string; kind: string },
  mounts?: Array<{ workspaceId: string }>,
): "local" | "virtual" {
  if (mounts === undefined) {
    return workspace.kind === "virtual" ? "virtual" : "local";
  }
  return isWorkspaceMounted(workspace.id, mounts) ? "local" : "virtual";
}

export function useLocalSettings() {
  return useQuery({
    queryKey: ["local-settings"],
    queryFn: () => apiFetch<LocalSettings>("/local/settings"),
    staleTime: 15_000,
  });
}

export function useTestAiModel() {
  return useMutation({
    mutationFn: () => apiFetch<{ success: boolean }>("/local/ai/test", { method: "POST" }),
  });
}

export function useSaveLocalSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      git?: string;
      tools?: Record<string, string>;
      ai?: { baseUrl?: string; model?: string; apiKey?: string };
    }) =>
      apiFetch<LocalSettings>("/local/settings", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["local-settings"] }),
  });
}

export function useDefaultDirectory() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<{ path: string }>("/local/directories/default", { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["local-settings"] }),
  });
}

export function useSelectDirectory() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const selected = await apiFetch<{ path?: string } | undefined>("/local/directories/select", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (!selected?.path) return "";
      await apiFetch("/local/settings", {
        method: "PATCH",
        body: JSON.stringify({ root: selected.path }),
      });
      return selected.path;
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["local-settings"] }),
  });
}

export function useRepositoryPath(repositoryId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["repository-path", repositoryId],
    queryFn: () => apiFetch<{ path: string }>(`/local/repositories/${repositoryId}/path`),
    enabled,
  });
}

export type GeneratedRepositorySummary = {
  domain?: string;
  role?: string;
  summary?: string;
  status?: string;
  error?: string;
  model?: string;
  userRevised?: boolean;
  userRevisedAt?: string;
  matchTerms?: string[];
  matchHints?: { strong?: string[]; weak?: string[] };
  techStack?: { items?: string[]; evidence?: string[] };
  entities?: {
    language?: string;
    languages?: string[];
    scanned?: boolean;
    note?: string;
    truncated?: boolean;
    items?: Array<{ name: string; path: string; kind?: string; language?: string }>;
  };
  structure?: {
    kind?: string;
    topDirs?: string[];
    workspaces?: string[];
    pages?: Array<{ name: string; path: string; kind?: string }>;
    apis?: Array<{ name: string; path: string; kind?: string }>;
    stores?: Array<{ name: string; path: string; kind?: string }>;
  };
};

export function useCloneRepository() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (repositoryId: string) =>
      apiFetch<{ path: string }>(`/local/repositories/${repositoryId}/clone`, { method: "POST" }),
    onSuccess: (_result, repositoryId) =>
      client.invalidateQueries({ queryKey: ["repository-path", repositoryId] }),
  });
}

export function useSaveRepositoryPath() {
  return useMutation({
    mutationFn: async (repositoryId: string) => {
      const selected = await apiFetch<{ path?: string } | undefined>("/local/directories/select", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (!selected?.path) return "";
      const saved = await apiFetch<{ path: string }>(`/local/repositories/${repositoryId}/path`, {
        method: "POST",
        body: JSON.stringify({ path: selected.path }),
      });
      return saved.path;
    },
  });
}

export type MountCommitPage = {
  commits: Array<{
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authoredAt: string;
  }>;
  total: number;
  hasMore: boolean;
  branch: string;
  baseRef: string;
  baseUpdatedAt?: string;
  unavailable?: string;
};

export function useMountCommits(
  workspaceId: string,
  repositoryId: string,
  compare: string,
  enabled: boolean,
  branch = "",
) {
  return useQuery({
    queryKey: ["mount-commits", workspaceId, repositoryId, compare, branch],
    queryFn: () => {
      const params = new URLSearchParams({ compare: compare || "production" });
      if (branch) params.set("branch", branch);
      return apiFetch<MountCommitPage>(
        `/local/workspaces/${workspaceId}/repositories/${repositoryId}/commits?${params.toString()}`,
      );
    },
    enabled,
  });
}

export function useMergeBranch() {
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      repositoryId: string;
      branch: string;
      target: "test" | "staging";
    }) =>
      apiFetch<
        | { status: "merged"; source: string; target: string; commit: string }
        | { status: "contained"; source: string; target: string }
        | { status: "conflict"; source: string; target: string; files: string[] }
      >(`/local/workspaces/${input.workspaceId}/repositories/${input.repositoryId}/merge`, {
        method: "POST",
        body: JSON.stringify({ target: input.target, branch: input.branch }),
      }),
  });
}

export function useApplyLocalWorkspace() {
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      repositories: Array<{ repository_id: string; branch_action: "existing" | "create" }>;
    }) =>
      apiFetch<{ updated: boolean }>(`/local/workspaces/${input.workspaceId}/apply`, {
        method: "POST",
        body: JSON.stringify({ repositories: input.repositories }),
      }),
  });
}

export function useMaterializeWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (workspaceId: string) =>
      apiFetch<{ path: string }>(`/local/workspaces/${workspaceId}/materialize`, {
        method: "POST",
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["local-mounts"] });
      client.invalidateQueries({ queryKey: ["workspace-folders"] });
    },
  });
}

export function useMaterializeLog(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["materialize-log", workspaceId],
    queryFn: () =>
      apiFetch<{ state: string; logs: string[]; error: string }>(
        `/local/workspaces/${workspaceId}/materialize-log`,
      ),
    enabled: enabled && Boolean(workspaceId),
    refetchInterval: enabled ? 800 : false,
  });
}

export function useWorkspaceFolders(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["workspace-folders", workspaceId],
    queryFn: () =>
      apiFetch<{
        needsSync?: boolean;
        directory?: string;
        folders: Array<{ repositoryId: string; exists: boolean }>;
      }>(`/local/workspaces/${workspaceId}/folders`),
    enabled: enabled && Boolean(workspaceId),
  });
}

export function useRemoveLocalWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { workspaceId: string; discardChanges?: boolean }) =>
      apiFetch<{ removed?: boolean; requiresConfirmation?: boolean; warnings?: string[] }>(
        `/local/workspaces/${input.workspaceId}/remove`,
        {
          method: "POST",
          body: JSON.stringify({ discardChanges: Boolean(input.discardChanges) }),
        },
      ),
    onSuccess: (result) => {
      if (!result.removed) return;
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["local-mounts"] });
    },
  });
}

export type ReleaseAudit = {
  runId?: string;
  results: Array<{
    repositoryId: string;
    alias: string;
    status: string;
    error: string;
    branches: Array<{ name: string; label: string }>;
    outside: string[];
  }>;
  excluded: Array<{ alias?: string; reason?: string }>;
  uncovered: Array<{ id?: string; key?: string }>;
  stale?: boolean;
  scriptChanges?: {
    status: string;
    items: Array<{ repository: string; branch: string; path: string; reason: string }>;
  };
};

export function useReleaseAudit(releaseId: string) {
  return useQuery({
    queryKey: ["release-audit", releaseId],
    queryFn: () => apiFetch<ReleaseAudit>(`/local/releases/${releaseId}/audit`),
    enabled: Boolean(releaseId),
  });
}

export function useAuditRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (releaseId: string) =>
      apiFetch<{ id: string; result: string; summary: string }>(
        `/local/releases/${releaseId}/audit`,
        { method: "POST" },
      ),
    onSuccess: (_result, releaseId) => {
      client.invalidateQueries({ queryKey: ["reviews"] });
      client.invalidateQueries({ queryKey: ["release-audit", releaseId] });
    },
  });
}

export function useLaunchTool() {
  return useMutation({
    mutationFn: (input: { workspaceId: string; ide: string; repositoryId?: string }) =>
      apiFetch<{ opened: boolean }>("/local/tools/launch", {
        method: "POST",
        body: JSON.stringify(input),
      }),
  });
}

const SESSION_STATUS: Record<string, string> = {
  unknown: "未知",
  processing: "处理中",
  completed: "已完成",
  waiting: "等待操作",
  interrupted: "已中断",
  failed: "失败",
};

const SESSION_TOOL: Record<string, string> = {
  cursor: "Cursor",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};

export function sessionStatusLabel(status?: string) {
  return SESSION_STATUS[status || "unknown"] || "未知";
}

export function sessionToolLabel(tool?: string) {
  return SESSION_TOOL[tool || ""] || tool || "Agent";
}

export function useAgentSessions(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["agent-sessions", workspaceId],
    queryFn: () =>
      apiFetch<{ sessions: AgentSession[] }>(`/local/workspaces/${workspaceId}/agent-sessions`),
    enabled,
    refetchInterval: enabled ? 5000 : false,
  });
}

export function useOpenAgentSession() {
  return useMutation({
    mutationFn: (input: { workspaceId: string; target: string }) =>
      apiFetch<{ opened: boolean }>(`/local/workspaces/${input.workspaceId}/agent-sessions/open`, {
        method: "POST",
        body: JSON.stringify({ target: input.target }),
      }),
  });
}

export type DiscoveredWorkspace = {
  slug: string;
  description: string;
  directory: string;
  filePath: string;
  repositories: Array<{ alias: string; branch: string; mode: string }>;
};

export function useDiscoveredWorkspaces() {
  return useQuery({
    queryKey: ["discovered-workspaces"],
    queryFn: () => apiFetch<{ items: DiscoveredWorkspace[] }>("/local/discovered-workspaces"),
  });
}

export function useRecognizeWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (directory: string) =>
      apiFetch<{ id: string; directory: string }>("/local/discovered-workspaces/recognize", {
        method: "POST",
        body: JSON.stringify({ directory }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["discovered-workspaces"] });
      client.invalidateQueries({ queryKey: ["local-mounts"] });
      client.invalidateQueries({ queryKey: ["local-settings"] });
    },
  });
}

export function useReadAgentSessions() {
  return useMutation({
    mutationFn: (workspaceId: string) =>
      apiFetch<{ sessions: AgentSession[] }>(`/local/workspaces/${workspaceId}/agent-sessions`),
  });
}
