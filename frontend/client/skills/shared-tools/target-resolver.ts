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
  const firstRes = await fetch(`${apiOrigin}${route}${sep}page=1&page_size=100`);
  if (!firstRes.ok) throw new Error(`请求 ${route} 失败（HTTP ${firstRes.status}）`);
  const first = (await firstRes.json()) as PageDto<T>;
  const items = [...(first.items ?? [])];
  const size = first.page_size > 0 ? first.page_size : 100;
  const pages = Math.ceil((first.total ?? items.length) / size);
  for (let page = 2; page <= pages; page += 1) {
    const res = await fetch(`${apiOrigin}${route}${sep}page=${page}&page_size=100`);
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
