import { clientBackendFetch } from "./api-client.ts";

export type MemberDto = {
  slug: string;
  display_name: string;
  aliases: string[];
  active_requirement_count: number;
  active_workspace_count: number;
  last_seen_at?: string | null;
};

export type RequirementDto = {
  id: string;
  key: string;
  title: string;
  owner?: string;
  content_md?: string;
  cancelled_at?: string | null;
  acceptance_items?: Array<{ id?: string; content: string; checked_at?: string | null }>;
};

export type RepositoryGroupBriefDto = {
  id: string;
  name: string;
  is_primary: boolean;
};

export type RepositoryDto = {
  id: string;
  alias: string;
  remote_url: string | null;
  subpath?: string;
  commit_compare_branch: string;
  review_enabled?: boolean;
  ai_summary_enabled?: boolean;
  groups?: RepositoryGroupBriefDto[];
};

export type RepositoryGroupMemberDto = {
  repository_id: string;
  alias: string;
  remote_url: string | null;
  subpath?: string;
  commit_compare_branch: string;
  review_enabled?: boolean;
  is_primary: boolean;
  sort_order: number;
};

export type RepositoryGroupDto = {
  id: string;
  name: string;
  description: string;
  sort_order: number;
  primary_count: number;
  total_count: number;
  members: RepositoryGroupMemberDto[];
};

export type WorkspaceDto = {
  id: string;
  slug: string;
  owner?: string;
  description: string;
  kind: string;
  requirement_id: string | null;
  archived_at: string | null;
  repositories?: Array<{
    repository_id: string;
    branch: string;
    from_ref?: string;
    mode: string;
    subpath?: string;
  }>;
};

export type ReleaseDto = {
  id: string;
  name: string;
  release_date: string | null;
  notes_md?: string;
  published_at?: string | null;
  archived_at: string | null;
  requirement_ids?: string[];
};

export type PageDto<T> = { items: T[]; total: number; page: number; page_size: number };

export type ActionDiffChange = {
  field: string;
  label: string;
  before: string;
  after: string;
};

export function parseTaskRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^\$task:([A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_.\[\]]+)?$/.exec(trimmed);
  return match ? match[1] : null;
}

export async function fetchAllApiPages<T>(apiOrigin: string, route: string): Promise<T[]> {
  const separator = route.includes("?") ? "&" : "?";
  const firstRes = await clientBackendFetch(apiOrigin, `${route}${separator}page=1&page_size=100`);
  if (!firstRes.ok) throw new Error(`请求 ${route} 失败（HTTP ${firstRes.status}）`);
  const first = (await firstRes.json()) as PageDto<T>;
  const items = [...(first.items ?? [])];
  const size = first.page_size > 0 ? first.page_size : 100;
  const pages = Math.ceil((first.total ?? items.length) / size);
  for (let page = 2; page <= pages; page += 1) {
    const res = await clientBackendFetch(
      apiOrigin,
      `${route}${separator}page=${page}&page_size=100`,
    );
    if (!res.ok) break;
    const body = (await res.json()) as PageDto<T>;
    items.push(...(body.items ?? []));
  }
  return items;
}

export async function fetchRepositoryGroups(apiOrigin: string): Promise<RepositoryGroupDto[]> {
  const res = await clientBackendFetch(apiOrigin, "/api/repository-groups");
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { items?: RepositoryGroupDto[] } | null;
  return Array.isArray(body?.items) ? body.items : [];
}

export async function fetchTeamMembers(apiOrigin: string): Promise<MemberDto[]> {
  const res = await clientBackendFetch(apiOrigin, "/api/members").catch(() => null);
  if (!res?.ok) return [];
  const body = (await res.json().catch(() => null)) as { items?: MemberDto[] } | null;
  return Array.isArray(body?.items) ? body.items : [];
}

export function resolveOwnerSlug(members: MemberDto[], rawOwner?: string): string {
  const needle = String(rawOwner || "")
    .trim()
    .replace(/^[@＠]+/, "")
    .trim();
  if (!needle) return "";
  const low = needle.toLowerCase();
  const bySlug = members.find((item) => item.slug.toLowerCase() === low);
  if (bySlug) return bySlug.slug;
  const byDisplay = members.find((item) => (item.display_name || "").trim().toLowerCase() === low);
  if (byDisplay) return byDisplay.slug;
  const byAlias = members.find((item) =>
    (item.aliases ?? []).some((alias) => alias.trim().toLowerCase() === low),
  );
  if (byAlias) return byAlias.slug;
  return low;
}

export function findRepositoryGroup(
  groups: RepositoryGroupDto[],
  query: string,
): RepositoryGroupDto | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    groups.find((item) => item.id.toLowerCase() === needle) ||
    groups.find((item) => item.name.toLowerCase() === needle) ||
    groups.find((item) => item.name.toLowerCase().includes(needle))
  );
}

export function validateRemoteUrl(remoteUrl: string): string {
  const value = remoteUrl.trim();
  if (!value) throw new Error("请提供远程仓库地址");
  if (/^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+(?:\.git)?$/.test(value)) return value;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("远程仓库地址仅支持 HTTPS 或 SSH 格式");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
    throw new Error("远程仓库地址仅支持 HTTPS 或 SSH 格式");
  }
  if (parsed.protocol === "https:" && (parsed.username || parsed.password)) {
    throw new Error("请勿在远程仓库地址中携带密码或令牌");
  }
  return value;
}

export function normalizeSubpathInput(
  value: string,
  message = "子目录必须是仓库内相对路径",
): string {
  const subpath = value.trim();
  if (!subpath) return "";
  const parts = subpath.replace(/\\/g, "/").split("/");
  if (
    subpath.startsWith("/") ||
    subpath.startsWith("\\") ||
    /^[A-Za-z]:/.test(subpath) ||
    parts.includes("..") ||
    subpath.includes("\0")
  ) {
    throw new Error(message);
  }
  return subpath;
}

export function isTemporaryRequirementKey(value: string): boolean {
  return /^D-\d+$/.test(value) || value.startsWith("DRAFT-");
}

export function summarizeDiffValue(value: string, maxLen = 48): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return "空";
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function resolveEntityStrict<T>(
  rows: T[],
  query: string,
  spec: {
    emptyError: string;
    notFoundError: (raw: string) => string;
    ambiguousError: (candidates: string) => string;
    exactMatch: (rows: T[], needle: string) => T | undefined;
    secondaryExact?: (rows: T[], needle: string) => T[];
    fuzzyFilter: (item: T, needle: string) => boolean;
    formatCandidate: (item: T) => string;
  },
): T {
  const needle = query.trim().toLowerCase();
  if (!needle) throw new Error(spec.emptyError);
  const exact = spec.exactMatch(rows, needle);
  if (exact) return exact;
  if (spec.secondaryExact) {
    const exactList = spec.secondaryExact(rows, needle);
    if (exactList.length === 1) return exactList[0];
    if (exactList.length > 1) {
      const candidates = exactList.slice(0, 5).map(spec.formatCandidate).join("、");
      throw new Error(spec.ambiguousError(candidates));
    }
  }
  const fuzzy = rows.filter((item) => spec.fuzzyFilter(item, needle));
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) {
    const candidates = fuzzy.slice(0, 5).map(spec.formatCandidate).join("、");
    throw new Error(spec.ambiguousError(candidates));
  }
  throw new Error(spec.notFoundError(query));
}

export function resolveRequirementStrict(
  rows: RequirementDto[],
  query: string,
  action = "操作",
): RequirementDto {
  return resolveEntityStrict(rows, query, {
    emptyError: `请指定要${action}的需求编号、标题或 ID`,
    notFoundError: (raw) => `找不到需求「${raw}」`,
    ambiguousError: (candidates) => `匹配到多条需求，请指定准确的需求编号：${candidates}`,
    exactMatch: (list, needle) =>
      list.find((item) => item.id.toLowerCase() === needle) ||
      list.find((item) => item.key.toLowerCase() === needle) ||
      list.find((item) => item.key.replace(/^#/, "").toLowerCase() === needle.replace(/^#/, "")),
    secondaryExact: (list, needle) =>
      list.filter((item) => item.title.trim().toLowerCase() === needle),
    fuzzyFilter: (item, needle) =>
      item.title.toLowerCase().includes(needle) || item.key.toLowerCase().includes(needle),
    formatCandidate: (item) => `${item.key}（${item.title}）`,
  });
}

export function resolveWorkspaceStrict(
  rows: WorkspaceDto[],
  query: string,
  action = "操作",
): WorkspaceDto {
  return resolveEntityStrict(rows, query, {
    emptyError: `请指定要${action}的 Workspace 名称或 ID`,
    notFoundError: (raw) => `找不到 Workspace「${raw}」`,
    ambiguousError: (candidates) =>
      `匹配到多个 Workspace，请指定准确的 Workspace 名称：${candidates}`,
    exactMatch: (list, needle) => {
      const normalized = needle.replace(/^cw-/, "");
      return (
        list.find((item) => item.id.toLowerCase() === needle) ||
        list.find((item) => item.slug.toLowerCase() === needle) ||
        list.find((item) => item.slug.toLowerCase() === normalized)
      );
    },
    fuzzyFilter: (item, needle) =>
      `${item.slug} ${item.description}`.toLowerCase().includes(needle),
    formatCandidate: (item) => item.slug,
  });
}

export function resolveRepositoryStrict(
  rows: RepositoryDto[],
  query: string,
  action = "操作",
): RepositoryDto {
  return resolveEntityStrict(rows, query, {
    emptyError: `请指定要${action}的仓库别名或 ID`,
    notFoundError: (raw) => `找不到仓库「${raw}」`,
    ambiguousError: (candidates) => `匹配到多个仓库，请指定准确的仓库别名：${candidates}`,
    exactMatch: (list, needle) =>
      list.find((item) => item.id.toLowerCase() === needle) ||
      list.find((item) => item.alias.toLowerCase() === needle),
    fuzzyFilter: (item, needle) => item.alias.toLowerCase().includes(needle),
    formatCandidate: (item) => item.alias,
  });
}

export function resolveReleaseStrict(
  rows: ReleaseDto[],
  query: string,
  action = "操作",
): ReleaseDto {
  return resolveEntityStrict(rows, query, {
    emptyError: `请指定要${action}的版本号、发布日期或 ID`,
    notFoundError: (raw) => `找不到版本「${raw}」`,
    ambiguousError: (candidates) => `匹配到多个版本，请指定准确的版本号或发布日期：${candidates}`,
    exactMatch: (list, needle) => list.find((item) => item.id.toLowerCase() === needle),
    secondaryExact: (list, needle) =>
      list.filter(
        (item) =>
          item.name.toLowerCase() === needle || (item.release_date || "").toLowerCase() === needle,
      ),
    fuzzyFilter: (item, needle) =>
      `${item.name} ${item.release_date || ""} ${item.notes_md || ""}`
        .toLowerCase()
        .includes(needle),
    formatCandidate: (item) =>
      item.release_date ? `${item.name}（${item.release_date}）` : item.name,
  });
}

export function resolveRepositoryGroupStrict(
  rows: RepositoryGroupDto[],
  query: string,
  action = "操作",
): RepositoryGroupDto {
  return resolveEntityStrict(rows, query, {
    emptyError: `请明确指定要${action}的仓库分组名称或 ID`,
    notFoundError: (raw) => `未找到仓库分组「${raw}」`,
    ambiguousError: (candidates) => `匹配到多个仓库分组，请指定准确的分组名称：${candidates}`,
    exactMatch: (list, needle) =>
      list.find((item) => item.id.toLowerCase() === needle) ||
      list.find((item) => item.name.toLowerCase() === needle),
    fuzzyFilter: (item, needle) => item.name.toLowerCase().includes(needle),
    formatCandidate: (item) => item.name,
  });
}

export function deriveWorkspaceSlug(key: string, used: string[]): string {
  const base =
    "requirement-" +
    (key
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/\.{2,}/g, "-")
      .replace(/^requirements?-/, "")
      .slice(0, 64) || "workspace");
  const taken = new Set(used);
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base}-${index}`) && index < 100) index += 1;
  return `${base}-${index}`;
}

export function deriveRepositoryAlias(remoteUrl: string): string {
  const trimmed = remoteUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const tail = trimmed.split(/[/:]/).filter(Boolean).at(-1) || "repo";
  return tail.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "repo";
}

export function findRequirement(rows: RequirementDto[], query: string): RequirementDto | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  return (
    rows.find((item) => item.id.toLowerCase() === needle) ||
    rows.find((item) => item.key.toLowerCase() === needle) ||
    rows.find((item) => item.key.replace(/^#/, "").toLowerCase() === needle.replace(/^#/, "")) ||
    rows.find((item) => item.title.toLowerCase().includes(needle))
  );
}
