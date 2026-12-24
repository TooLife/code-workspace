import fs from "node:fs";
import path from "node:path";
import { clientBackendFetch } from "../../api-client.ts";
import type { RepoCatalogEntry, WorkspaceRepoMount } from "../../runtime/index.ts";
import type { SkillChatInvocation } from "../types.ts";

export type ReleaseSummaryDto = {
  id: string;
  name: string;
  release_date: string | null;
  notes_md?: string;
  archived_at?: string | null;
  requirement_ids?: string[];
};

export type RepositorySummaryDto = {
  id: string;
  alias: string;
  remote_url: string | null;
  subpath?: string;
  commit_compare_branch: string;
  ai_summary_json?: string;
  ai_summary_head?: string;
};

type PageDto<T> = { items: T[]; total: number; page: number; page_size: number };

export async function fetchAllSkillPages<T>(apiOrigin: string, route: string): Promise<T[]> {
  const sep = route.includes("?") ? "&" : "?";
  const firstRes = await clientBackendFetch(apiOrigin, `${route}${sep}page=1&page_size=100`);
  if (!firstRes.ok) throw new Error(`请求 ${route} 失败（HTTP ${firstRes.status}）`);
  const first = (await firstRes.json()) as PageDto<T>;
  const items = [...(first.items ?? [])];
  const size = first.page_size > 0 ? first.page_size : 100;
  const pages = Math.ceil((first.total ?? items.length) / size);
  for (let page = 2; page <= pages; page += 1) {
    const res = await clientBackendFetch(apiOrigin, `${route}${sep}page=${page}&page_size=100`);
    if (!res.ok) break;
    const body = (await res.json()) as PageDto<T>;
    items.push(...(body.items ?? []));
  }
  return items;
}

export async function resolveTargetRelease(
  ctx: SkillChatInvocation,
): Promise<{ release: ReleaseSummaryDto | null; candidates: ReleaseSummaryDto[] }> {
  const releases = (await fetchAllSkillPages<ReleaseSummaryDto>(ctx.apiOrigin, "/api/releases"))
    .filter((item) => !item.archived_at)
    .sort((a, b) => (a.release_date || "9999-99-99").localeCompare(b.release_date || "9999-99-99"));

  const explicitId =
    typeof ctx.params?.release_id === "string"
      ? ctx.params.release_id.trim()
      : typeof ctx.params?.releaseId === "string"
        ? ctx.params.releaseId.trim()
        : "";
  const explicitName =
    typeof ctx.params?.release_name === "string"
      ? ctx.params.release_name.trim()
      : typeof ctx.params?.release === "string"
        ? ctx.params.release.trim()
        : "";

  if (explicitId) {
    const byId = releases.find((item) => item.id === explicitId);
    if (byId) return { release: byId, candidates: releases };
  }

  const releaseMention = ctx.mentions.find((item) => item.type === "release");
  if (releaseMention) {
    const byMention =
      releases.find((item) => item.id === releaseMention.id) ||
      releases.find((item) => item.name.toLowerCase() === releaseMention.label.toLowerCase());
    if (byMention) return { release: byMention, candidates: releases };
  }

  const haystack = `${explicitName} ${ctx.userMessage}`.toLowerCase();
  const byName = releases.find((item) => haystack.includes(item.name.toLowerCase()));
  if (byName) return { release: byName, candidates: releases };

  const dateMatch = haystack.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (dateMatch) {
    const byDate = releases.find((item) => item.release_date === dateMatch[1]);
    if (byDate) return { release: byDate, candidates: releases };
  }

  if (releases.length === 1 && !explicitName) {
    return { release: releases[0], candidates: releases };
  }

  return { release: null, candidates: releases };
}

export async function resolveTargetRepository(
  ctx: SkillChatInvocation,
): Promise<{ repository: RepositorySummaryDto | null; candidates: RepositorySummaryDto[] }> {
  const repos = await fetchAllSkillPages<RepositorySummaryDto>(ctx.apiOrigin, "/api/repositories");

  const explicitId =
    typeof ctx.params?.repository_id === "string"
      ? ctx.params.repository_id.trim()
      : typeof ctx.params?.repositoryId === "string"
        ? ctx.params.repositoryId.trim()
        : "";
  const explicitAlias =
    typeof ctx.params?.repository === "string"
      ? ctx.params.repository.trim()
      : typeof ctx.params?.alias === "string"
        ? ctx.params.alias.trim()
        : "";

  if (explicitId) {
    const byId = repos.find((item) => item.id === explicitId);
    if (byId) return { repository: byId, candidates: repos };
  }

  const repoMention = ctx.mentions.find((item) => item.type === "repository");
  if (repoMention) {
    const byMention =
      repos.find((item) => item.id === repoMention.id) ||
      repos.find((item) => item.alias.toLowerCase() === repoMention.label.toLowerCase());
    if (byMention) return { repository: byMention, candidates: repos };
  }

  const haystack = `${explicitAlias} ${ctx.userMessage}`.toLowerCase();
  const byExact = repos.find(
    (item) => explicitAlias && item.alias.toLowerCase() === explicitAlias.toLowerCase(),
  );
  if (byExact) return { repository: byExact, candidates: repos };

  const byMentionText = repos
    .slice()
    .sort((a, b) => b.alias.length - a.alias.length)
    .find((item) => haystack.includes(item.alias.toLowerCase()));
  if (byMentionText) return { repository: byMentionText, candidates: repos };

  return { repository: null, candidates: repos };
}

type WorkspaceApiDto = {
  id: string;
  slug: string;
  requirement_id?: string | null;
  archived_at?: string | null;
  repositories?: Array<{ repository_id: string; branch?: string }>;
};

type RequirementApiDto = {
  id: string;
  key: string;
  title: string;
  cancelled_at?: string | null;
};

export type ResolvedCodeSearchScope = {
  scopeMode: "workspace" | "explicit" | "all";
  repositories: RepoCatalogEntry[];
  workspaceMounts: WorkspaceRepoMount[];
  workspaceNames: string[];
  requirementKeys?: string[];
  missingRequestedAliases: string[];
};

function mountFolderPath(
  directory: string,
  repositoryId: string,
  alias: string,
  repositoryFolders?: Record<string, string>,
): string {
  const mapped = repositoryFolders?.[repositoryId];
  if (mapped && fs.existsSync(path.join(directory, mapped))) {
    return path.join(directory, mapped);
  }
  if (directory && fs.existsSync(path.join(directory, repositoryId))) {
    return path.join(directory, repositoryId);
  }
  return path.join(directory, mapped || alias);
}

function parseExplicitRepoParams(params?: Record<string, unknown>): string[] {
  if (!params) return [];
  const raw: string[] = [];
  if (Array.isArray(params.repositories)) {
    for (const item of params.repositories) {
      const value = String(item || "").trim();
      if (value) raw.push(value);
    }
  } else if (typeof params.repositories === "string") {
    for (const item of params.repositories.split(/[,，、\s]+/)) {
      const value = item.trim();
      if (value) raw.push(value);
    }
  }
  for (const key of ["repository", "repository_id", "alias"] as const) {
    const value = typeof params[key] === "string" ? String(params[key]).trim() : "";
    if (value) raw.push(value);
  }
  return [...new Set(raw)];
}

/**
 * Resolves the per-turn repository scope for `/code-search`.
 * Always resets scope per turn: uses explicit `@workspace` / `@repository` mentions or explicit
 * `params.repositories` if provided; otherwise searches all registered repositories without
 * inheriting previous turns' repository sets.
 */
export async function resolveCodeSearchScope(
  ctx: SkillChatInvocation,
): Promise<ResolvedCodeSearchScope> {
  const catalog = await fetchAllSkillPages<RepositorySummaryDto>(
    ctx.apiOrigin,
    "/api/repositories",
  );
  const repoById = new Map(catalog.map((repo) => [repo.id, repo]));
  const repoByLowerAlias = new Map(catalog.map((repo) => [repo.alias.toLowerCase(), repo]));
  const toCatalogEntry = (repo: RepositorySummaryDto): RepoCatalogEntry => ({
    id: repo.id,
    alias: repo.alias,
    remoteUrl: repo.remote_url,
    subpath: repo.subpath || "",
    commitCompareBranch: repo.commit_compare_branch || "production",
    aiSummaryJson: repo.ai_summary_json || "",
  });

  const wsMentions = ctx.mentions.filter((item) => item.type === "workspace");
  const reqMentions = ctx.mentions.filter((item) => item.type === "requirement");
  const repoMentions = ctx.mentions.filter((item) => item.type === "repository");
  const paramRepos = parseExplicitRepoParams(ctx.params);
  const paramWorkspace =
    typeof ctx.params?.workspace === "string" ? ctx.params.workspace.trim() : "";
  const paramRequirement =
    typeof ctx.params?.requirement === "string" ? ctx.params.requirement.trim() : "";

  const selectedIds = new Set<string>();
  const workspaceMounts: WorkspaceRepoMount[] = [];
  const workspaceNames: string[] = [];
  const requirementKeys: string[] = [];
  const missingRequestedAliases: string[] = [];

  const needWorkspaceLookup =
    wsMentions.length > 0 ||
    reqMentions.length > 0 ||
    Boolean(paramWorkspace) ||
    Boolean(paramRequirement);

  if (needWorkspaceLookup) {
    const state = ctx.loadState();
    const [allWorkspaces, allRequirements] = await Promise.all([
      fetchAllSkillPages<WorkspaceApiDto>(ctx.apiOrigin, "/api/workspaces?include_archived=true"),
      reqMentions.length > 0 || paramRequirement
        ? fetchAllSkillPages<RequirementApiDto>(
            ctx.apiOrigin,
            "/api/requirements?include_archived=true",
          )
        : Promise.resolve([] as RequirementApiDto[]),
    ]);
    const matchedWsMap = new Map<string, WorkspaceApiDto>();
    const addWorkspace = (ws: WorkspaceApiDto | undefined) => {
      if (ws && !ws.archived_at) matchedWsMap.set(ws.id, ws);
    };

    for (const mention of wsMentions) {
      addWorkspace(
        allWorkspaces.find((item) => item.id === mention.id) ||
          allWorkspaces.find((item) => item.slug.toLowerCase() === mention.label.toLowerCase()),
      );
    }
    if (paramWorkspace) {
      const lower = paramWorkspace.toLowerCase();
      addWorkspace(
        allWorkspaces.find(
          (item) => item.id.toLowerCase() === lower || item.slug.toLowerCase() === lower,
        ),
      );
    }

    const matchedReqIds = new Set<string>();
    for (const mention of reqMentions) {
      const req =
        allRequirements.find((item) => item.id === mention.id) ||
        allRequirements.find(
          (item) =>
            mention.label.toLowerCase().startsWith(item.key.toLowerCase()) ||
            item.key.toLowerCase() === mention.label.toLowerCase(),
        );
      if (req) {
        matchedReqIds.add(req.id);
        requirementKeys.push(req.key);
      }
    }
    if (paramRequirement) {
      const lower = paramRequirement.toLowerCase();
      const req = allRequirements.find(
        (item) => item.id.toLowerCase() === lower || item.key.toLowerCase() === lower,
      );
      if (req) {
        matchedReqIds.add(req.id);
        requirementKeys.push(req.key);
      }
    }
    if (matchedReqIds.size > 0) {
      for (const ws of allWorkspaces) {
        if (ws.requirement_id && matchedReqIds.has(ws.requirement_id)) {
          addWorkspace(ws);
        }
      }
    }

    const seenMountKey = new Set<string>();
    for (const ws of matchedWsMap.values()) {
      workspaceNames.push(ws.slug);
      const localMount = state.mounts[ws.id];
      for (const entry of ws.repositories ?? []) {
        const repo = repoById.get(entry.repository_id);
        if (!repo) continue;
        selectedIds.add(repo.id);
        if (localMount?.directory) {
          const dir = mountFolderPath(
            localMount.directory,
            repo.id,
            repo.alias,
            localMount.repositoryFolders,
          );
          const mountKey = `${repo.id}:${dir}`;
          if (!seenMountKey.has(mountKey)) {
            seenMountKey.add(mountKey);
            workspaceMounts.push({
              repositoryId: repo.id,
              alias: repo.alias,
              directory: dir,
              branch: entry.branch || "",
            });
          }
        }
      }
    }
  }

  for (const mention of repoMentions) {
    const repo = repoById.get(mention.id) || repoByLowerAlias.get(mention.label.toLowerCase());
    if (repo) selectedIds.add(repo.id);
    else if (mention.label.trim()) missingRequestedAliases.push(mention.label.trim());
  }

  for (const token of paramRepos) {
    const repo = repoById.get(token) || repoByLowerAlias.get(token.toLowerCase());
    if (repo) selectedIds.add(repo.id);
    else missingRequestedAliases.push(token);
  }

  const hasExplicitSelection =
    wsMentions.length > 0 ||
    reqMentions.length > 0 ||
    repoMentions.length > 0 ||
    paramRepos.length > 0 ||
    Boolean(paramWorkspace) ||
    Boolean(paramRequirement);
  if (hasExplicitSelection) {
    const repositories = [...selectedIds]
      .map((id) => repoById.get(id))
      .filter((item): item is RepositorySummaryDto => Boolean(item))
      .map(toCatalogEntry);
    return {
      scopeMode: workspaceNames.length > 0 ? "workspace" : "explicit",
      repositories,
      workspaceMounts,
      workspaceNames,
      ...(requirementKeys.length ? { requirementKeys: [...new Set(requirementKeys)] } : {}),
      missingRequestedAliases: [...new Set(missingRequestedAliases)],
    };
  }

  return {
    scopeMode: "all",
    repositories: catalog.map(toCatalogEntry),
    workspaceMounts: [],
    workspaceNames: [],
    missingRequestedAliases: [],
  };
}
