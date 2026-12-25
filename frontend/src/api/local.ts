import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiClientError, apiFetch, readSseStream } from "./client.ts";

export type PublicAiModelProfile = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  contextLimit?: number;
};

export type AiModelRole = "chat" | "coordinator" | "worker" | "compact" | "vision";

export type AvailableAiModel = {
  id: string;
  ownedBy?: string;
};

export type AiModelsResponse = {
  configured: boolean;
  baseUrl: string;
  models: AvailableAiModel[];
  error?: string;
};

export type PublicMcpServerConfig = {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  secretEnvKeys?: string[];
  secretHeaderKeys?: string[];
  approvalPolicy?: "auto_readonly" | "always_confirm_writes" | "confirm_all";
  timeoutMs?: number;
  status?: {
    ok: boolean;
    toolCount: number;
    tools: Array<{
      name: string;
      qualifiedName: string;
      description: string;
      readOnly: boolean;
      approvalMode?: "auto" | "sql_write_only" | "confirm";
    }>;
    latencyMs: number;
    checkedAt: string;
    serverInfo?: { name?: string; version?: string };
    error?: string;
  } | null;
};

export type LocalSettings = {
  root: string;
  git?: string;
  gitVersion?: string;
  gitReady?: boolean;
  mountedWorkspaceCount?: number;
  tools?: Record<string, string>;
  toolAvailability?: Record<string, boolean>;
  paths?: { workspaces?: string; reports?: string; skills?: string };
  ai?: { baseUrl: string; model: string; apiKeySet: boolean };
  aiProfiles?: PublicAiModelProfile[];
  aiRouting?: Partial<Record<AiModelRole, string>>;
  mcpServers?: PublicMcpServerConfig[];
};

export type AgentSession = {
  id: string;
  title: string;
  tool: string;
  status?: string;
  updatedAt?: string;
  target?: string;
  latestSummary?: string;
  touchedFiles?: string[];
  writtenFilesCount?: number;
  planCount?: number;
  pendingOrBlocked?: string;
  turnCount?: number;
};

export function useLocalMounts(enabled = true) {
  return useQuery({
    queryKey: ["local-mounts"],
    queryFn: () =>
      apiFetch<{ items: Array<{ workspaceId: string; directory: string; workspaceFile: string }> }>(
        "/local/mounts",
      ),
    enabled,
    staleTime: 15_000,
  });
}

export function isWorkspaceMounted(
  workspaceId: string,
  mounts?: Array<{ workspaceId: string }>,
): boolean {
  return Boolean(mounts?.some((mount) => mount.workspaceId === workspaceId));
}

/** 按本机探测结果排序：可用工具排在前面，本机未安装的排在后面并标注 available=false。 */
export function sortToolsByAvailability<T extends { id: string }>(
  tools: readonly T[],
  availability?: Record<string, boolean>,
): Array<T & { available: boolean }> {
  const annotated = tools.map((tool) => ({
    ...tool,
    available: availability === undefined ? true : availability[tool.id] === true,
  }));
  const availableTools = annotated.filter((tool) => tool.available);
  const unavailableTools = annotated.filter((tool) => !tool.available);
  return [...availableTools, ...unavailableTools];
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
    mutationFn: (profileId?: string) =>
      apiFetch<{ success: boolean; profileId?: string; model?: string }>("/local/ai/test", {
        method: "POST",
        body: JSON.stringify(profileId ? { profileId } : {}),
      }),
  });
}

export function useAiModels(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["local-ai-models"],
    queryFn: () => apiFetch<AiModelsResponse>("/local/ai/models"),
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
    retry: false,
  });
}

export function useRefreshAiModels() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<AiModelsResponse>("/local/ai/models?refresh=1"),
    onSuccess: (data) => {
      client.setQueryData(["local-ai-models"], data);
    },
  });
}

export function useSaveLocalSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      git?: string;
      tools?: Record<string, string>;
      ai?: { baseUrl?: string; model?: string; apiKey?: string };
      aiProfiles?: Array<{
        id: string;
        name: string;
        baseUrl: string;
        model: string;
        apiKey?: string;
        contextLimit?: number;
      }>;
      aiRouting?: Partial<Record<AiModelRole, string>>;
    }) =>
      apiFetch<LocalSettings>("/local/settings", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["local-ai-models"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useMcpServers() {
  return useQuery({
    queryKey: ["local-mcp-servers"],
    queryFn: () => apiFetch<{ items: PublicMcpServerConfig[] }>("/local/mcp/servers"),
    staleTime: 15_000,
  });
}

export function useSaveMcpServer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (server: {
      id: string;
      name: string;
      enabled: boolean;
      transport: "stdio" | "http";
      command?: string;
      args?: string[];
      cwd?: string;
      url?: string;
      env?: Record<string, string>;
      headers?: Record<string, string>;
      approvalPolicy?: "auto_readonly" | "always_confirm_writes" | "confirm_all";
      timeoutMs?: number;
    }) =>
      apiFetch<{ server: PublicMcpServerConfig }>(
        `/local/mcp/servers/${encodeURIComponent(server.id)}`,
        {
          method: "PUT",
          body: JSON.stringify(server),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-mcp-servers"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useDeleteMcpServer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/local/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-mcp-servers"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useTestMcpServer() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{
        ok: boolean;
        serverId: string;
        serverName: string;
        toolCount: number;
        tools: Array<{
          name: string;
          qualifiedName: string;
          description: string;
          readOnly: boolean;
          approvalMode?: "auto" | "sql_write_only" | "confirm";
        }>;
        latencyMs: number;
        checkedAt: string;
        error?: string;
      }>(`/local/mcp/servers/${encodeURIComponent(id)}/test`, { method: "POST" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-mcp-servers"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export type SkillCatalogItem = {
  id: string;
  name: string;
  description: string;
  mode: "isolated" | "inline";
  runner?: "builtin" | "declarative";
  modelRole?: AiModelRole;
  explicitOnly?: boolean;
  longRunning: boolean;
  targetEntity: "release" | "repository" | "workspace" | "requirement" | "none";
  tools: string[];
  triggers: string[];
  budget: { maxRounds?: number; maxTokens?: number; timeoutMs?: number };
  source: "builtin" | "user";
  isBuiltin: boolean;
  hasUserOverride: boolean;
  runnable: boolean;
  runnerKind: "inline" | "builtin" | "declarative";
  enabled: boolean;
  promptTokens: number;
  prompt: string;
};

export type DeclarativeToolOption = {
  id: string;
  label: string;
  category: "code" | "workbench" | "mcp";
  description: string;
};

export type AgentToolCatalogItem = {
  name: string;
  label: string;
  category: string;
  scope: "chat" | "skill";
  access: "read" | "write_confirm" | "meta";
  description: string;
  parameters: Record<string, unknown>;
  tokens: number;
  enabled: boolean;
  canDisable: boolean;
};

export type AgentToolsCatalogResponse = {
  items: AgentToolCatalogItem[];
  disabledTools: string[];
  summary: {
    total: number;
    chatTools: number;
    skillTools: number;
    enabledCount: number;
    disabledCount: number;
    totalTokens: number;
  };
};

export function useAgentToolsCatalog() {
  return useQuery({
    queryKey: ["local-agent-tools"],
    queryFn: () => apiFetch<AgentToolsCatalogResponse>("/local/agent/tools"),
    staleTime: 15_000,
  });
}

export function useToggleAgentTool() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; enabled: boolean }) =>
      apiFetch<{ name: string; enabled: boolean; disabledTools: string[] }>(
        `/local/agent/tools/${encodeURIComponent(input.name)}/enabled`,
        { method: "PUT", body: JSON.stringify({ enabled: input.enabled }) },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-agent-tools"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useResetAgentTools() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<{ disabledTools: string[] }>("/local/agent/tools/reset", {
        method: "POST",
        body: "{}",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-agent-tools"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useSkillCatalog() {
  return useQuery({
    queryKey: ["local-skill-catalog"],
    queryFn: () =>
      apiFetch<{
        items: SkillCatalogItem[];
        summary?: {
          total: number;
          builtinCount: number;
          customCount: number;
          enabledCount: number;
        };
        declarativeTools: DeclarativeToolOption[];
        userSkillsDir: string;
      }>("/local/skills/catalog"),
    staleTime: 15_000,
  });
}

export function useToggleSkillEnabled() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; enabled: boolean }) =>
      apiFetch<{ id: string; enabled: boolean; disabledSkills: string[] }>(
        `/local/skills/${encodeURIComponent(input.id)}/enabled`,
        { method: "PUT", body: JSON.stringify({ enabled: input.enabled }) },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-skill-catalog"] });
      void client.invalidateQueries({ queryKey: ["agent-skills"] });
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useSaveCustomSkill() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      id: string;
      name: string;
      description: string;
      mode: "isolated" | "inline";
      modelRole?: AiModelRole;
      longRunning?: boolean;
      targetEntity?: "release" | "repository" | "workspace" | "requirement" | "none";
      tools?: string[];
      triggers?: string[];
      budget?: { maxRounds?: number; maxTokens?: number; timeoutMs?: number };
      prompt: string;
    }) =>
      apiFetch<SkillCatalogItem>(`/local/skills/${encodeURIComponent(input.id)}`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-skill-catalog"] });
      void client.invalidateQueries({ queryKey: ["agent-skills"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useDeleteCustomSkill() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ deleted: boolean; revertedToBuiltin: boolean }>(
        `/local/skills/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["local-skill-catalog"] });
      void client.invalidateQueries({ queryKey: ["agent-skills"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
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

export type ManagedCliTool =
  "claudecode-cli" | "codex-cli" | "cursor-cli" | "opencode-cli" | "grok-cli";

export type ManagedCliTier = "tier1" | "tier2";
export type ManagedCliPermissionMode = "plan" | "edit" | "auto";
export type ManagedCliResumeMode = "fresh" | "native" | "fallback_handoff";

export type ManagedCliUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
};

export type ManagedCliEventKind =
  | "session_init"
  | "thinking"
  | "assistant_text"
  | "tool_use"
  | "tool_result"
  | "result"
  | "error"
  | "status";

export type ManagedCliStructuredEvent = {
  seq: number;
  timestamp: string;
  kind: ManagedCliEventKind;
  summary: string;
  detail?: string;
  toolName?: string;
  toolId?: string;
  filePath?: string;
  isError?: boolean;
  sessionId?: string;
  model?: string;
  usage?: ManagedCliUsage;
};

export type AcceptanceFileChange = {
  path: string;
  status: "M" | "A" | "D" | "R" | "U" | "??";
  insertions: number;
  deletions: number;
  binary?: boolean;
  preexistingDirty?: boolean;
  patch?: string;
  patchTruncated?: boolean;
};

export type AcceptanceCommitEntry = {
  sha: string;
  subject: string;
};

export type AcceptanceRepoReport = {
  repositoryId?: string;
  alias: string;
  folderPath: string;
  branch: string;
  headBefore: string;
  headAfter: string;
  newCommits: AcceptanceCommitEntry[];
  files: AcceptanceFileChange[];
  untouchedPreexistingFiles?: string[];
  insertions: number;
  deletions: number;
};

export type ManagedCliAcceptanceReport = {
  collectedAt: string;
  hasChanges: boolean;
  totals: {
    scannedRepos: number;
    changedRepos: number;
    changedFiles: number;
    insertions: number;
    deletions: number;
    newCommits: number;
    untouchedPreexistingFiles?: number;
  };
  repos: AcceptanceRepoReport[];
  requirement?: {
    id: string;
    key?: string;
    title: string;
    acceptanceItems: Array<{ content: string; checked: boolean }>;
  };
};

export type ManagedCliRun = {
  runId: string;
  threadId: string;
  parentRunId?: string;
  turnIndex: number;
  workspaceId: string;
  tool: ManagedCliTool;
  tier: ManagedCliTier;
  permissionMode: ManagedCliPermissionMode;
  cwd: string;
  prompt: string;
  commandPreview: string;
  briefPath?: string;
  resumeMode?: ManagedCliResumeMode;
  resumeFallbackReason?: string;
  resumedFromSessionId?: string;
  externalSessionId?: string;
  model?: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  output: string;
  outputTruncated?: boolean;
  events: ManagedCliStructuredEvent[];
  eventsTruncated?: boolean;
  finalSummary?: string;
  usage?: ManagedCliUsage;
  acceptance?: ManagedCliAcceptanceReport;
  error?: string;
};

export const MANAGED_CLI_TOOL_OPTIONS: Array<{
  id: ManagedCliTool;
  label: string;
  tier: ManagedCliTier;
  summary: string;
}> = [
  {
    id: "claudecode-cli",
    label: "Claude Code CLI",
    tier: "tier1",
    summary: "Tier 1 · 结构化流式 + 多轮续聊",
  },
  {
    id: "cursor-cli",
    label: "Cursor Agent CLI",
    tier: "tier1",
    summary: "Tier 1 · 结构化流式 + 多轮续聊",
  },
  { id: "codex-cli", label: "Codex CLI", tier: "tier2", summary: "Tier 2 · 通用托管 + Diff 验收" },
  {
    id: "opencode-cli",
    label: "OpenCode CLI",
    tier: "tier2",
    summary: "Tier 2 · 通用托管 + Diff 验收",
  },
  {
    id: "grok-cli",
    label: "Grok Build CLI",
    tier: "tier1",
    summary: "Tier 1 · 结构化流式 + 多轮续聊",
  },
];

export const MANAGED_CLI_PERMISSION_OPTIONS: Array<{
  id: ManagedCliPermissionMode;
  label: string;
  hint: string;
}> = [
  { id: "plan", label: "只读分析（plan）", hint: "仅分析代码与输出方案，不修改本地文件" },
  { id: "edit", label: "编辑代码（edit，默认）", hint: "允许编辑工作区代码，不放开高危全权命令" },
  {
    id: "auto",
    label: "全自动高权限（auto）",
    hint: "跳过交互权限审批直接执行编辑与命令，请仅在受控分支使用",
  },
];

export function useLaunchTool() {
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      ide: string;
      repositoryId?: string;
      writeHandoff?: boolean;
      handoffNote?: string;
      injectPrompt?: boolean;
      initialPrompt?: string;
      copyPromptToClipboard?: boolean;
    }) =>
      apiFetch<{
        opened: boolean;
        injectedPrompt?: boolean;
        copiedPrompt?: boolean;
        guiPrompt?: string;
        briefPath?: string;
        briefFilename?: string;
        launchPrompt?: string;
      }>("/local/tools/launch", {
        method: "POST",
        body: JSON.stringify(input),
      }),
  });
}

export function useHandoffCliRunToGui() {
  return useMutation({
    mutationFn: (input: { runId: string }) =>
      apiFetch<{
        opened: boolean;
        mode: "session_resume" | "workspace_open";
        tool: string;
        label: string;
        target?: string;
        copiedPrompt?: boolean;
      }>(`/local/cli-runs/${encodeURIComponent(input.runId)}/handoff-gui`, {
        method: "POST",
      }),
  });
}

export function useWorkspaceCliRuns(workspaceId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["workspace-cli-runs", workspaceId],
    queryFn: () =>
      apiFetch<{ items: ManagedCliRun[] }>(
        `/local/workspaces/${encodeURIComponent(workspaceId)}/cli-runs`,
      ),
    enabled: enabled && Boolean(workspaceId),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => item.status === "running") ? 3000 : false;
    },
  });
}

export function useCliRunThread(runId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["cli-run-thread", runId],
    queryFn: () =>
      apiFetch<{ threadId: string; items: ManagedCliRun[] }>(
        `/local/cli-runs/${encodeURIComponent(runId)}/thread`,
      ),
    enabled: enabled && Boolean(runId),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => item.status === "running") ? 3000 : false;
    },
  });
}

export function useStartManagedCliRun() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      tool?: ManagedCliTool;
      prompt: string;
      writeHandoff?: boolean;
      handoffNote?: string;
      repositoryId?: string;
      permissionMode?: ManagedCliPermissionMode;
      resumeRunId?: string;
    }) =>
      apiFetch<{ run: ManagedCliRun }>(
        `/local/workspaces/${encodeURIComponent(input.workspaceId)}/cli-runs`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(input.tool ? { tool: input.tool } : {}),
            prompt: input.prompt,
            ...(input.writeHandoff !== undefined ? { writeHandoff: input.writeHandoff } : {}),
            ...(input.handoffNote ? { handoffNote: input.handoffNote } : {}),
            ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
            ...(input.resumeRunId ? { resumeRunId: input.resumeRunId } : {}),
          }),
        },
      ),
    onSuccess: (data, vars) => {
      void client.invalidateQueries({
        queryKey: ["workspace-cli-runs", data.run.workspaceId],
      });
      void client.invalidateQueries({
        queryKey: ["cli-run-thread", data.run.threadId],
      });
      if (vars.resumeRunId) {
        void client.invalidateQueries({
          queryKey: ["cli-run-thread", vars.resumeRunId],
        });
      }
    },
  });
}

export function useCancelManagedCliRun() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { runId: string; workspaceId: string; threadId?: string }) =>
      apiFetch<{ run: ManagedCliRun }>(
        `/local/cli-runs/${encodeURIComponent(input.runId)}/cancel`,
        { method: "POST" },
      ),
    onSuccess: (data, vars) => {
      void client.invalidateQueries({ queryKey: ["workspace-cli-runs", vars.workspaceId] });
      void client.invalidateQueries({ queryKey: ["agent-sessions", vars.workspaceId] });
      void client.invalidateQueries({
        queryKey: ["cli-run-thread", vars.threadId || data.run.threadId || vars.runId],
      });
    },
  });
}

export type ManagedCliEventStreamPayload = {
  event: ManagedCliStructuredEvent;
  externalSessionId?: string;
  model?: string;
  usage?: ManagedCliUsage;
  finalSummary?: string;
};

export async function streamManagedCliRun(
  runId: string,
  handlers: {
    onMeta?: (run: ManagedCliRun) => void;
    onEvent?: (payload: ManagedCliEventStreamPayload) => void;
    onChunk?: (chunk: string, stream: "stdout" | "stderr") => void;
    onDone?: (run: ManagedCliRun) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`/local/cli-runs/${encodeURIComponent(runId)}/stream`, {
    method: "GET",
    signal,
  });
  if (!response.ok) {
    throw new ApiClientError("连接托管 CLI 日志流失败", response.status);
  }
  if (!response.body) return;
  await readSseStream(response.body, (eventName, parsed) => {
    if (eventName === "cli_meta" && parsed.run) {
      handlers.onMeta?.(parsed.run as ManagedCliRun);
    } else if (eventName === "cli_event" && parsed.event) {
      handlers.onEvent?.({
        event: parsed.event as ManagedCliStructuredEvent,
        ...(typeof parsed.externalSessionId === "string"
          ? { externalSessionId: parsed.externalSessionId }
          : {}),
        ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
        ...(parsed.usage ? { usage: parsed.usage as ManagedCliUsage } : {}),
        ...(typeof parsed.finalSummary === "string" ? { finalSummary: parsed.finalSummary } : {}),
      });
    } else if (eventName === "cli_chunk" && typeof parsed.chunk === "string") {
      handlers.onChunk?.(parsed.chunk, parsed.stream === "stderr" ? "stderr" : "stdout");
    } else if (eventName === "cli_done" && parsed.run) {
      handlers.onDone?.(parsed.run as ManagedCliRun);
    }
  });
}

export function useGenerateWorkspaceHandoff() {
  return useMutation({
    mutationFn: (input: { workspaceId: string; note?: string }) =>
      apiFetch<{
        path: string;
        filename: string;
        markdown: string;
        launchPrompt: string;
        updatedAt: string;
      }>(`/local/workspaces/${encodeURIComponent(input.workspaceId)}/handoff-brief`, {
        method: "POST",
        body: JSON.stringify({ note: input.note || "" }),
      }),
  });
}

export type RequirementPredevJobStep = {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  status: string;
  summary?: string;
  duration_ms?: number;
};

export type RequirementPredevJob = {
  id: string;
  skillId: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  steps: RequirementPredevJobStep[];
  markdown: string;
  usageTokens: number;
  error: string;
  startedAt: string;
  finishedAt?: string;
};

export function useTriggerRequirementPredevAnalysis() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      requirementId: string;
      repositories?: string[];
      extraQuestion?: string;
    }) =>
      apiFetch<{ jobId: string; alreadyRunning: boolean; job: RequirementPredevJob }>(
        `/local/requirements/${encodeURIComponent(input.requirementId)}/predev-analysis`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(input.repositories?.length ? { repositories: input.repositories } : {}),
            ...(input.extraQuestion ? { extraQuestion: input.extraQuestion } : {}),
          }),
        },
      ),
    onSuccess: (_data, variables) => {
      client.invalidateQueries({
        queryKey: ["requirement-predev-job", variables.requirementId],
      });
    },
  });
}

export function useRequirementPredevJob(requirementId: string, enabled = true) {
  return useQuery({
    queryKey: ["requirement-predev-job", requirementId],
    queryFn: () =>
      apiFetch<{ job: RequirementPredevJob | null }>(
        `/local/requirements/${encodeURIComponent(requirementId)}/predev-analysis/job`,
      ),
    enabled: Boolean(requirementId) && enabled,
    refetchInterval: (query) => {
      const state = query.state.data?.job?.state;
      return state === "queued" || state === "running" ? 1500 : false;
    },
    staleTime: 1000,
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
  antigravity: "Antigravity",
  grok: "Grok",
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

export type SystemReleaseInfo = {
  tagName: string;
  version: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt: string;
  targetCommitish: string;
};

export type SchemaMigrationPreviewItem = {
  file: string;
  revision: string;
  summary: string;
  destructiveOps: string[];
  riskLevel: "normal" | "destructive";
};

export type SystemUpdateDiffSummary = {
  targetTag: string;
  targetCommit: string;
  changedFilesCount: number;
  lockfileChanged: boolean;
  backendChanged: boolean;
  uvLockChanged: boolean;
  migrations: SchemaMigrationPreviewItem[];
  hasDestructiveMigration: boolean;
};

export type SystemUpdateIssue = {
  code: string;
  message: string;
  details?: string[];
};

export type SystemUpdateStage =
  | "idle"
  | "preflight"
  | "fetching"
  | "checking_changes"
  | "updating_code"
  | "installing_deps"
  | "building_frontend"
  | "syncing_backend"
  | "restarting"
  | "completed"
  | "rolled_back"
  | "failed";

export type SystemUpdateJobLog = {
  at: string;
  stage: SystemUpdateStage;
  level: "info" | "warn" | "error";
  message: string;
};

export type SystemUpdateJob = {
  jobId: string;
  stage: SystemUpdateStage;
  targetTag: string;
  targetVersion: string;
  fromVersion: string;
  previousHead: string;
  previousBranch: string | null;
  targetCommit: string;
  startedAt: string;
  finishedAt?: string;
  error: string;
  rolledBack: boolean;
  rollbackError?: string;
  syncBackend: boolean;
  needsOfflineHandoff: boolean;
  backupPath?: string;
  appliedMigrations: string[];
  diffSummary?: SystemUpdateDiffSummary | null;
  actionCardId?: string;
  previousBootId: string;
  logs: SystemUpdateJobLog[];
};

export type SystemBackendVersionStatus = {
  reachable: boolean;
  mode: "local_source" | "docker_local" | "remote" | "unknown";
  version: string | null;
  commit: string | null;
  pid: number | null;
  repoRoot: string;
  startedAt: string | null;
  alembicCurrent: string | null;
  alembicHead: string | null;
  schemaStatus: "up_to_date" | "pending_migration" | "unknown";
  versionMismatch: boolean;
  willSyncBackend: boolean;
  upgradeHint: string;
};

export type SystemUpdateStatus = {
  bootId: string;
  repo: string;
  currentVersion: string;
  currentCommit: string;
  currentBranch: string | null;
  checkState: "idle" | "checking" | "available" | "up_to_date" | "error";
  hasUpdate: boolean;
  noReleases: boolean;
  lastCheckedAt?: string;
  checkError: string;
  latestRelease: SystemReleaseInfo | null;
  preflight: {
    canAutoUpdate: boolean;
    isGitRepo: boolean;
    repoRoot: string;
    currentVersion: string;
    currentCommit: string;
    currentBranch: string | null;
    gitRemote: string;
    gitRemoteUrl: string;
    restartMode: "launcher" | "launchd" | "detached" | "dev_watch";
    blockers: SystemUpdateIssue[];
    warnings: SystemUpdateIssue[];
  };
  activeTasks: {
    chatTurns: number;
    skillJobs: number;
    managedCliRuns: number;
    total: number;
  };
  backend: SystemBackendVersionStatus;
  job: SystemUpdateJob | null;
  settings: {
    autoCheck: boolean;
    checkIntervalMinutes: number;
    ignoredVersion: string;
  };
};

export type SystemUpdatePlan = {
  targetTag: string;
  targetVersion: string;
  currentVersion: string;
  currentCommit: string;
  release: SystemReleaseInfo | null;
  preflight: SystemUpdateStatus["preflight"];
  backend: SystemBackendVersionStatus;
  activeTasks: SystemUpdateStatus["activeTasks"];
  diff: SystemUpdateDiffSummary | null;
  branchDiverged: boolean;
  needsOfflineHandoff: boolean;
  canProceed: boolean;
  blockers: SystemUpdateIssue[];
  warnings: SystemUpdateIssue[];
};

const ACTIVE_UPDATE_STAGES = new Set<SystemUpdateStage>([
  "preflight",
  "fetching",
  "checking_changes",
  "updating_code",
  "installing_deps",
  "building_frontend",
  "syncing_backend",
  "restarting",
]);

export function isUpdateJobActive(job?: SystemUpdateJob | null): boolean {
  return Boolean(job && ACTIVE_UPDATE_STAGES.has(job.stage));
}

function normalizeSystemUpdateStatus(raw: unknown): SystemUpdateStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<SystemUpdateStatus>;
  if (typeof obj.bootId !== "string" || typeof obj.currentVersion !== "string") {
    return null;
  }
  return obj as SystemUpdateStatus;
}

export function useSystemUpdateStatus() {
  return useQuery({
    queryKey: ["system-update-status"],
    queryFn: async () => {
      const raw = await apiFetch<unknown>("/local/update/status");
      return normalizeSystemUpdateStatus(raw);
    },
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    retry: false,
  });
}

export function useCheckSystemUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<SystemUpdateStatus>("/local/update/check", {
        method: "POST",
        body: "{}",
      }),
    onSuccess: (data) => {
      client.setQueryData(["system-update-status"], normalizeSystemUpdateStatus(data));
    },
  });
}

export function useSystemUpdatePlan() {
  return useMutation({
    mutationFn: (targetTag?: string) =>
      apiFetch<SystemUpdatePlan>("/local/update/plan", {
        method: "POST",
        body: JSON.stringify(targetTag ? { targetTag } : {}),
      }),
  });
}

export function useSaveUpdateSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: {
      autoCheck?: boolean;
      checkIntervalMinutes?: number;
      ignoredVersion?: string;
    }) =>
      apiFetch<SystemUpdateStatus>("/local/update/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: (data) => {
      client.setQueryData(["system-update-status"], normalizeSystemUpdateStatus(data));
    },
  });
}

export function useStartSystemUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      targetTag?: string;
      syncBackend?: boolean;
      forceCancelActiveTasks?: boolean;
      actionCardId?: string;
    }) =>
      apiFetch<{ jobId: string; job: SystemUpdateJob }>("/local/update/install", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["system-update-status"] });
    },
  });
}

export type LocalTeamMemberBrief = {
  slug: string;
  display_name: string;
  aliases: string[];
  active_requirement_count: number;
  active_workspace_count: number;
};

export type LocalTeamImHandles = {
  wecomUserId?: string;
  mobile?: string;
  feishuOpenId?: string;
};

export type LocalTeamConfig = {
  enabled?: boolean;
  apiOrigin: string;
  effectiveApiOrigin: string;
  defaultApiOrigin: string;
  member: string;
  displayName: string;
  aliases: string[];
  imHandles?: LocalTeamImHandles;
  teamTokenSet: boolean;
  onboardingDismissed?: boolean;
  needsOnboarding?: boolean;
  deviceId: string;
  mcpEndpoint: string;
  mcpConfigSnippet: string;
  profileSynced?: boolean;
};

export type LocalTeamTestResult = {
  ok: boolean;
  apiOrigin: string;
  latencyMs: number;
  health: { ok: boolean; error?: string };
  api: {
    ok: boolean;
    memberCount: number;
    members?: LocalTeamMemberBrief[];
    error?: string;
  };
  mcp: { ok: boolean; endpoint: string; toolCount: number; error?: string };
};

export type LocalOnboardingBootstrapResponse = {
  steps: Array<{
    id: string;
    kind: "thinking" | "tool" | "mcp";
    title: string;
    subtitle: string;
    tool_name?: string;
    server_name?: string;
    duration_ms: number;
    status: "running" | "completed" | "error";
    summary: string;
    detail: string;
  }>;
  markdown: string;
  proposal: {
    intent: "configure_user";
    title: string;
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
  };
  team: LocalTeamConfig;
  probe: LocalTeamTestResult;
};

export type LocalOnboardingApplyResponse = {
  status: "succeeded" | "dismissed";
  team: LocalTeamConfig;
  probe?: LocalTeamTestResult;
  result: Record<string, unknown>;
};

export function useLocalTeam() {
  return useQuery({
    queryKey: ["local-team"],
    queryFn: () => apiFetch<LocalTeamConfig>("/local/team"),
    staleTime: 15_000,
  });
}

export function resolveTeamModeEnabled(team?: LocalTeamConfig | null): boolean {
  if (!team) return false;
  if (typeof team.enabled === "boolean") return team.enabled;
  return Boolean(team.member?.trim() || team.apiOrigin?.trim());
}

export function useTeamMode() {
  const query = useLocalTeam();
  const enabled = resolveTeamModeEnabled(query.data);
  const currentMember = enabled ? query.data?.member || "" : "";
  return {
    enabled,
    currentMember,
    displayName: enabled ? query.data?.displayName || currentMember : "",
    isLoading: query.isLoading,
    data: query.data,
  };
}

export function useSaveLocalTeam() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      enabled?: boolean;
      apiOrigin?: string;
      member?: string;
      displayName?: string;
      aliases?: string[];
      imHandles?: LocalTeamImHandles;
      teamToken?: string;
      clearTeamToken?: boolean;
      onboardingDismissed?: boolean;
      claimUnowned?: boolean;
      allowMemberSwitch?: boolean;
    }) =>
      apiFetch<LocalTeamConfig>("/local/team", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: (saved) => {
      client.setQueryData(["local-team"], saved);
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["agent-skills"] });
      void client.invalidateQueries({ queryKey: ["local-skill-catalog"] });
      void client.invalidateQueries({ queryKey: ["local-agent-tools"] });
      void client.invalidateQueries({ queryKey: ["pipeline-watch-config"] });
      void client.invalidateQueries({ queryKey: ["members"] });
      void client.invalidateQueries({ queryKey: ["requirements"] });
      void client.invalidateQueries({ queryKey: ["workspaces"] });
      void client.invalidateQueries({ queryKey: ["releases"] });
      void client.invalidateQueries({ queryKey: ["repositories"] });
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["handoffs"] });
      void client.invalidateQueries({ queryKey: ["handoff-summary"] });
      void client.invalidateQueries({ queryKey: ["deploy-watches"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}

export function useTestLocalTeam() {
  return useMutation({
    mutationFn: (body?: {
      apiOrigin?: string;
      teamToken?: string;
      mcpToken?: string;
      member?: string;
    }) =>
      apiFetch<LocalTeamTestResult>("/local/team/test", {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      }),
  });
}

export function useBootstrapUserOnboarding() {
  return useMutation({
    mutationFn: (body?: { userMessage?: string }) =>
      apiFetch<LocalOnboardingBootstrapResponse>("/local/team/onboarding-bootstrap", {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      }),
  });
}

export function useApplyUserOnboarding() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiFetch<LocalOnboardingApplyResponse>("/local/team/onboarding-apply", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => {
      if (data.team) {
        client.setQueryData(["local-team"], data.team);
      } else {
        void client.invalidateQueries({ queryKey: ["local-team"] });
      }
      void client.invalidateQueries({ queryKey: ["local-settings"] });
      void client.invalidateQueries({ queryKey: ["members"] });
      void client.invalidateQueries({ queryKey: ["requirements"] });
      void client.invalidateQueries({ queryKey: ["workspaces"] });
      void client.invalidateQueries({ queryKey: ["releases"] });
      void client.invalidateQueries({ queryKey: ["repositories"] });
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
      void client.invalidateQueries({ queryKey: ["agent-context-meta"] });
    },
  });
}
