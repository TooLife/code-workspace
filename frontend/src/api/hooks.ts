import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client.ts";
import type {
  ClaimUnownedResult,
  NotificationChannel,
  NotificationPurpose,
  Page,
  PushPlanDraft,
  PushPlanSettings,
  Release,
  Repository,
  RepositoryGroup,
  RepositoryPipelineConfig,
  VersionNumbering,
  Requirement,
  RequirementCollisionsResponse,
  Review,
  TeamMember,
  WorkspaceDefinition,
} from "./types.ts";

async function fetchAllPages<T>(path: string, pageSize: number, extra = ""): Promise<Page<T>> {
  const suffix = extra ? "&" + extra : "";
  const first = await apiFetch<Page<T>>(`${path}?page_size=${pageSize}${suffix}`);
  const items = [...first.items];
  const size = first.page_size > 0 ? first.page_size : pageSize;
  const pages = Math.ceil(first.total / size);
  for (let page = 2; page <= pages; page += 1) {
    const next = await apiFetch<Page<T>>(`${path}?page_size=${pageSize}&page=${page}${suffix}`);
    items.push(...next.items);
  }
  return { ...first, items };
}

function usePagedResource<T>(
  queryKeyName: string,
  path: string,
  pageSize?: number,
  includeArchived = false,
  enabled = true,
) {
  const extra = includeArchived ? "include_archived=true" : "";
  return useQuery({
    queryKey: [queryKeyName, pageSize ?? 0, includeArchived],
    queryFn: () =>
      pageSize
        ? fetchAllPages<T>(path, pageSize, extra)
        : apiFetch<Page<T>>(path + (extra ? "?" + extra : "")),
    enabled,
    staleTime: 15_000,
  });
}

export function useRequirements(pageSize?: number, includeArchived = false, enabled = true) {
  return usePagedResource<Requirement>(
    "requirements",
    "/api/requirements",
    pageSize,
    includeArchived,
    enabled,
  );
}

export function useCreateRequirement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { key?: string; title: string; owner?: string; content_md?: string }) =>
      apiFetch<Requirement>("/api/requirements", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["members"] });
    },
  });
}

export function useUpdateRequirement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      title?: string;
      owner?: string;
      content_md?: string;
      key?: string;
      acceptance_items?: string[];
    }) => {
      const { id, ...patch } = body;
      return apiFetch<Requirement>(`/api/requirements/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["members"] });
    },
  });
}

export function useCancelRequirement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<Requirement>(`/api/requirements/${id}/cancel`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["requirements"] }),
  });
}

export function useRestoreRequirement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<Requirement>(`/api/requirements/${id}/restore`, { method: "POST" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["archive-requirements"] });
    },
  });
}

export function useRequirementCollisions(params: {
  requirementId?: string;
  repositoryIds?: string[];
  enabled?: boolean;
}) {
  const requirementId = (params.requirementId || "").trim();
  const repoIds = [...new Set((params.repositoryIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const repoKey = repoIds.slice().sort().join(",");
  const enabled = (params.enabled ?? true) && (Boolean(requirementId) || repoIds.length > 0);
  return useQuery({
    queryKey: ["requirement-collisions", requirementId, repoKey],
    queryFn: () => {
      const search = new URLSearchParams();
      if (requirementId) search.set("requirement_id", requirementId);
      if (repoIds.length > 0) search.set("repository_ids", repoIds.join(","));
      return apiFetch<RequirementCollisionsResponse>(
        `/api/requirements/collisions?${search.toString()}`,
      ).then((res) => ({
        repository_ids: Array.isArray(res.repository_ids) ? res.repository_ids : [],
        repository_aliases: Array.isArray(res.repository_aliases) ? res.repository_aliases : [],
        items: Array.isArray(res.items)
          ? res.items.filter(
              (item) =>
                Boolean(item?.requirement_key) &&
                Array.isArray(item?.shared_repository_aliases) &&
                item.shared_repository_aliases.length > 0,
            )
          : [],
      }));
    },
    enabled,
    staleTime: 10_000,
  });
}

export function useSaveRequirementPredevAnalysis() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { requirementId: string; markdown: string; analysis_json?: string }) =>
      apiFetch<Requirement>(
        `/api/requirements/${encodeURIComponent(input.requirementId)}/predev-analysis`,
        {
          method: "PUT",
          body: JSON.stringify({
            markdown: input.markdown,
            analysis_json: input.analysis_json ?? "",
          }),
        },
      ),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["requirement-collisions"] });
    },
  });
}

export function useClearRequirementPredevAnalysis() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (requirementId: string) =>
      apiFetch<Requirement>(
        `/api/requirements/${encodeURIComponent(requirementId)}/predev-analysis`,
        { method: "DELETE" },
      ),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["requirement-collisions"] });
    },
  });
}

export function useCreateRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      name?: string;
      notes_md: string;
      release_date?: string;
      requirement_ids?: string[];
      token?: string;
    }) => apiFetch<Release>("/api/releases", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["releases"] });
      client.invalidateQueries({ queryKey: ["requirements"] });
    },
  });
}

export function usePushPlanSettings() {
  return useQuery({
    queryKey: ["push-plan-settings"],
    queryFn: () => apiFetch<PushPlanSettings>("/api/settings/push-plan"),
  });
}

export function useSavePushPlanSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: PushPlanSettings) =>
      apiFetch<PushPlanSettings>("/api/settings/push-plan", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["push-plan-settings"] }),
  });
}

export function usePushPlan(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ["push-plan", id],
    queryFn: () => apiFetch<PushPlanDraft>(`/api/releases/${id}/push-plan`),
    enabled: Boolean(id) && enabled,
  });
}

export function useSavePushPlan(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      project_name: string;
      version_type: string;
      wiki: string;
      scripts: string;
      configs: string;
    }) =>
      apiFetch<PushPlanDraft>(`/api/releases/${id}/push-plan`, {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["push-plan", id] }),
  });
}

export function useVersionNumbering(enabled = true) {
  return useQuery({
    queryKey: ["version-numbering"],
    queryFn: () => apiFetch<VersionNumbering>("/api/settings/version-numbering"),
    enabled,
  });
}

export function useSaveVersionBaseline() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: string | { enabled?: boolean; start_version?: string; baseline?: string }) =>
      apiFetch<VersionNumbering>("/api/settings/version-numbering", {
        method: "PUT",
        body: JSON.stringify(typeof body === "string" ? { baseline: body } : body),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["version-numbering"] });
      client.invalidateQueries({ queryKey: ["releases"] });
    },
  });
}

export function useUpdateRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      notes_md?: string;
      release_date?: string | null;
      token?: string;
    }) => {
      const { id, ...patch } = body;
      return apiFetch<Release>(`/api/releases/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["releases"] }),
  });
}

export function useSplitRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      release_date: string;
      requirement_ids: string[];
      token?: string;
    }) =>
      apiFetch<Release>(`/api/releases/${body.id}/split`, {
        method: "POST",
        body: JSON.stringify({
          release_date: body.release_date,
          requirement_ids: body.requirement_ids,
          token: body.token,
        }),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["releases"] }),
  });
}

export function useScheduleRequirement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      requirement_id: string;
      release_date: string;
      token?: string;
      expected_release_id?: string | null;
    }) =>
      apiFetch<Release>(`/api/requirements/${body.requirement_id}/schedule`, {
        method: "POST",
        body: JSON.stringify({
          release_date: body.release_date,
          expected_release_id: body.expected_release_id ?? null,
          token: body.token,
        }),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["releases"] });
      client.invalidateQueries({ queryKey: ["requirements"] });
    },
  });
}

export function useReplaceReleaseRequirements() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { id: string; requirement_ids: string[] }) =>
      apiFetch<Release>(`/api/releases/${body.id}/requirements`, {
        method: "PUT",
        body: JSON.stringify({ requirement_ids: body.requirement_ids }),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["releases"] }),
  });
}

export function useArchiveRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<Release>(`/api/releases/${id}/archive`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["releases"] }),
  });
}

export function useRestoreRelease() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<Release>(`/api/releases/${id}/restore`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["releases"] }),
  });
}

export function useReleases(pageSize?: number, includeArchived = false, enabled = true) {
  return usePagedResource<Release>("releases", "/api/releases", pageSize, includeArchived, enabled);
}

export function useCreateRepository() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      alias: string;
      remote_url?: string;
      subpath?: string;
      commit_compare_branch?: string;
      review_enabled?: boolean;
      ai_summary_enabled?: boolean;
      pipeline_config?: RepositoryPipelineConfig;
    }) => apiFetch<Repository>("/api/repositories", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["repositories"] }),
  });
}

export function useDeleteRepository() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiFetch<void>(`/api/repositories/${id}`, { method: "DELETE" });
      await apiFetch<void>(`/local/repositories/${id}/path`, { method: "DELETE" });
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["repositories"] }),
  });
}

export function useUpdateRepository() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      alias?: string;
      remote_url?: string | null;
      subpath?: string;
      commit_compare_branch?: string;
      review_enabled?: boolean;
      ai_summary_enabled?: boolean;
      ai_summary_json?: string;
      pipeline_config?: RepositoryPipelineConfig;
    }) => {
      const { id, ...patch } = body;
      return apiFetch<Repository>(`/api/repositories/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["repositories"] });
      client.invalidateQueries({ queryKey: ["local-folders"] });
    },
  });
}

export function useRepositoryRequirements(repositoryId: string) {
  return useQuery({
    queryKey: ["repository-requirements", repositoryId],
    queryFn: async () => {
      const data = await apiFetch<unknown>(`/api/repositories/${repositoryId}/requirements`);
      return Array.isArray(data)
        ? (data as Array<{ id: string; key: string; title: string; owner?: string }>)
        : [];
    },
    enabled: Boolean(repositoryId),
    staleTime: 15_000,
  });
}

export function useRepositories(pageSize?: number, enabled = true) {
  return useQuery({
    queryKey: pageSize ? ["repositories", pageSize] : ["repositories"],
    queryFn: () =>
      pageSize
        ? fetchAllPages<Repository>("/api/repositories", pageSize)
        : apiFetch<Page<Repository>>("/api/repositories"),
    enabled,
    staleTime: 15_000,
  });
}

export function useRepositoryGroups() {
  return useQuery({
    queryKey: ["repository-groups"],
    queryFn: () => apiFetch<{ items: RepositoryGroup[]; total: number }>("/api/repository-groups"),
    staleTime: 15_000,
  });
}

export function useCreateRepositoryGroup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      name: string;
      description?: string;
      sort_order?: number;
      members: Array<{ repository_id: string; is_primary: boolean; sort_order?: number }>;
    }) =>
      apiFetch<RepositoryGroup>("/api/repository-groups", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["repository-groups"] });
      client.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
}

export function useUpdateRepositoryGroup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      name?: string;
      description?: string;
      sort_order?: number;
      members?: Array<{ repository_id: string; is_primary: boolean; sort_order?: number }>;
    }) => {
      const { id, ...patch } = body;
      return apiFetch<RepositoryGroup>(`/api/repository-groups/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["repository-groups"] });
      client.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
}

export function useDeleteRepositoryGroup() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/repository-groups/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["repository-groups"] });
      client.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
}

export function useCreateWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      slug: string;
      description: string;
      kind?: "local" | "virtual";
      requirement_id?: string;
      repositories: Array<{
        repository_id: string;
        branch: string;
        from_ref: string;
        mode: "worktree" | "checkout";
        subpath?: string;
      }>;
    }) =>
      apiFetch<WorkspaceDefinition>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["workspaces"] }),
  });
}

export function useUpdateWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      id: string;
      slug?: string;
      owner?: string;
      description?: string;
      requirement_id?: string;
      repositories?: Array<{
        repository_id: string;
        branch: string;
        from_ref: string;
        mode: "worktree" | "checkout";
        subpath?: string;
      }>;
    }) => {
      const { id, ...patch } = body;
      return apiFetch<WorkspaceDefinition>(`/api/workspaces/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["members"] });
    },
  });
}

export function useArchiveWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<WorkspaceDefinition>(`/api/workspaces/${id}/archive`, { method: "POST" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["archive-workspaces"] });
    },
  });
}

export function useRestoreWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<WorkspaceDefinition>(`/api/workspaces/${id}/restore`, { method: "POST" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["archive-workspaces"] });
    },
  });
}

export function useReviews() {
  return useQuery({
    queryKey: ["reviews"],
    queryFn: () => apiFetch<Page<Review>>("/api/reviews"),
    staleTime: 15_000,
  });
}

export function useNotifications() {
  return useQuery({
    queryKey: ["notifications"],
    queryFn: () => apiFetch<NotificationChannel[]>("/api/notifications"),
    staleTime: 15_000,
  });
}

export function useSaveNotificationChannels() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (
      channels: Array<{
        platform: "wecom" | "feishu";
        purpose?: NotificationPurpose;
        webhook: string;
        secret: string;
      }>,
    ) =>
      apiFetch<NotificationChannel[]>("/api/notifications", {
        method: "PUT",
        body: JSON.stringify({ channels }),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["notifications"] }),
  });
}

export function useClearNotification() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (purpose: NotificationPurpose) =>
      apiFetch<NotificationChannel[]>(`/api/notifications/${purpose}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["notifications"] }),
  });
}

export function useTestNotification() {
  return useMutation({
    mutationFn: (purpose: NotificationPurpose) =>
      apiFetch<{ state: string; message: string }>(`/api/notifications/${purpose}/test`, {
        method: "POST",
      }),
  });
}

export function useArchivedRequirements() {
  return useQuery({
    queryKey: ["archive-requirements"],
    queryFn: () => apiFetch<Page<Requirement>>("/api/archive/requirements"),
    staleTime: 15_000,
  });
}

export function useArchivedWorkspaces() {
  return useQuery({
    queryKey: ["archive-workspaces"],
    queryFn: () => apiFetch<Page<WorkspaceDefinition>>("/api/archive/workspaces"),
    staleTime: 15_000,
  });
}

export function useDeleteWorkspace() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (workspaceId: string) =>
      apiFetch<void>(`/api/workspaces/${workspaceId}`, { method: "DELETE" }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workspaces"] });
      client.invalidateQueries({ queryKey: ["requirements"] });
      client.invalidateQueries({ queryKey: ["releases"] });
    },
  });
}

export function useWorkspaces(pageSize?: number, includeArchived = false, enabled = true) {
  return usePagedResource<WorkspaceDefinition>(
    "workspaces",
    "/api/workspaces",
    pageSize,
    includeArchived,
    enabled,
  );
}

export function useMembers(enabled = true) {
  return useQuery({
    queryKey: ["members"],
    queryFn: async () => {
      const res = await apiFetch<{ items?: unknown[] }>("/api/members");
      const items = Array.isArray(res?.items)
        ? res.items.filter(
            (entry): entry is TeamMember =>
              Boolean(entry) &&
              typeof entry === "object" &&
              typeof (entry as TeamMember).slug === "string" &&
              typeof (entry as TeamMember).display_name === "string" &&
              Array.isArray((entry as TeamMember).aliases),
          )
        : [];
      return { items };
    },
    enabled,
    staleTime: 30_000,
  });
}

export function useClaimUnownedData() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<ClaimUnownedResult>("/api/members/claim-unowned", {
        method: "POST",
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["members"] });
      void client.invalidateQueries({ queryKey: ["requirements"] });
      void client.invalidateQueries({ queryKey: ["workspaces"] });
      void client.invalidateQueries({ queryKey: ["chat-sessions"] });
    },
  });
}
