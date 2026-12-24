import fs from "node:fs";
import os from "node:os";
import {
  buildBackendHeaders,
  MEMBER_SLUG_RE,
  normalizeBackendOrigin,
  normalizeMemberSlugClient,
  resolveApiOrigin,
} from "./api-client.ts";
import { discoverMcpServerTools, tryGit } from "./runtime/index.ts";
import {
  ensureDeviceId,
  isTeamModeEnabled,
  readState,
  writeState,
  type ClientState,
  type TeamImHandles,
} from "./state.ts";

export type TeamMemberBrief = {
  slug: string;
  display_name: string;
  aliases: string[];
  im_handles?: {
    wecom_userid: string;
    mobile: string;
    feishu_open_id: string;
  };
  active_requirement_count: number;
  active_workspace_count: number;
};

export type TeamPublicPayload = {
  enabled: boolean;
  apiOrigin: string;
  effectiveApiOrigin: string;
  defaultApiOrigin: string;
  member: string;
  displayName: string;
  aliases: string[];
  imHandles: {
    wecomUserId: string;
    mobile: string;
    feishuOpenId: string;
  };
  teamTokenSet: boolean;
  onboardingDismissed: boolean;
  needsOnboarding: boolean;
  deviceId: string;
  mcpEndpoint: string;
  mcpConfigSnippet: string;
};

export type TeamClaimSummary = {
  member: string;
  requirements: number;
  workspaces: number;
  chat_sessions: number;
  chat_attachments: number;
};

export type TeamSaveInput = {
  enabled?: boolean;
  apiOrigin?: string;
  member?: string;
  displayName?: string;
  aliases?: string[];
  imHandles?: TeamImHandles;
  teamToken?: string;
  clearTeamToken?: boolean;
  onboardingDismissed?: boolean;
  claimUnowned?: boolean;
  allowMemberSwitch?: boolean;
};

export type TeamSaveResult = TeamPublicPayload & {
  profileSynced: boolean;
  claimed?: TeamClaimSummary | null;
  enabledChanged: boolean;
  memberChanged: boolean;
  originChanged: boolean;
};

export type TeamProbeInput = {
  apiOrigin?: string;
  teamToken?: string;
  mcpToken?: string;
  member?: string;
};

export type TeamProbeResult = {
  ok: boolean;
  apiOrigin: string;
  latencyMs: number;
  health: { ok: boolean; error?: string };
  api: { ok: boolean; memberCount: number; members: TeamMemberBrief[]; error?: string };
  mcp: { ok: boolean; endpoint: string; toolCount: number; error?: string };
};

export type LocalIdentitySuggestion = {
  gitUserName: string;
  osUsername: string;
  suggestedSlug: string;
  suggestedDisplayName: string;
  source: "git" | "os" | "none";
};

export type UnownedDataCounts = {
  requirements: number;
  workspaces: number;
  total: number;
};

export function buildMcpConfigSnippet(mcpEndpoint: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "team-cwm": {
          url: mcpEndpoint,
        },
      },
    },
    null,
    2,
  );
}

export function buildTeamPublicPayload(
  state: ClientState,
  fallbackApiOrigin: string,
  deviceId: string,
): TeamPublicPayload {
  const enabled = isTeamModeEnabled(state);
  const effectiveApiOrigin = resolveApiOrigin(state, fallbackApiOrigin);
  const mcpEndpoint = `${effectiveApiOrigin}/mcp`;
  const member = state.team?.member || "";
  const onboardingDismissed = Boolean(state.team?.onboardingDismissed && !member);
  return {
    enabled,
    apiOrigin: state.team?.apiOrigin || "",
    effectiveApiOrigin,
    defaultApiOrigin: fallbackApiOrigin.replace(/\/+$/, ""),
    member,
    displayName: state.team?.displayName || "",
    aliases: state.team?.aliases ?? [],
    imHandles: {
      wecomUserId: state.team?.imHandles?.wecomUserId || "",
      mobile: state.team?.imHandles?.mobile || "",
      feishuOpenId: state.team?.imHandles?.feishuOpenId || "",
    },
    teamTokenSet: Boolean(state.team?.teamToken),
    onboardingDismissed,
    // 团队协作默认关闭，不自动弹出 /config-user；用户在设置页主动开启后再按需配置。
    needsOnboarding: false,
    deviceId,
    mcpEndpoint,
    mcpConfigSnippet: buildMcpConfigSnippet(mcpEndpoint),
  };
}

export function deriveMemberSlugFromName(raw: string): string {
  const normalized = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 32);
  return normalized && MEMBER_SLUG_RE.test(normalized) ? normalized : "";
}

function formatDisplayNameFallback(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-z0-9._-]+$/.test(trimmed)) {
    return trimmed
      .split(/[._-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return trimmed;
}

async function readGitUserNameWithTimeout(cwd: string, timeoutMs = 2_000): Promise<string> {
  if (!cwd || !fs.existsSync(cwd)) return "";
  try {
    const result = await Promise.race([
      tryGit(cwd, ["config", "--get", "user.name"]).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        setTimeout(() => resolve(undefined), timeoutMs).unref();
      }),
    ]);
    return (result || "").trim();
  } catch {
    return "";
  }
}

export async function detectLocalIdentitySuggestion(
  home: string,
): Promise<LocalIdentitySuggestion> {
  const state = readState(home);
  const gitCwd = state.root && fs.existsSync(state.root) ? state.root : os.homedir();
  const gitUserName = await readGitUserNameWithTimeout(gitCwd, 2_000);
  let osUsername = "";
  try {
    osUsername = (os.userInfo().username || "").trim();
  } catch {
    osUsername = (process.env.USER || process.env.USERNAME || "").trim();
  }

  const gitSlug = deriveMemberSlugFromName(gitUserName);
  const osSlug = deriveMemberSlugFromName(osUsername);
  const suggestedSlug = gitSlug || osSlug;
  const suggestedDisplayName = gitUserName || formatDisplayNameFallback(osUsername);
  const source: LocalIdentitySuggestion["source"] = gitUserName
    ? "git"
    : osUsername
      ? "os"
      : "none";

  return {
    gitUserName,
    osUsername,
    suggestedSlug,
    suggestedDisplayName,
    source,
  };
}

function parseMemberBriefList(items: unknown): TeamMemberBrief[] {
  if (!Array.isArray(items)) return [];
  const list: TeamMemberBrief[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const slug = typeof rec.slug === "string" ? rec.slug.trim() : "";
    if (!slug) continue;
    const displayName = typeof rec.display_name === "string" ? rec.display_name.trim() : slug;
    const aliases = Array.isArray(rec.aliases)
      ? rec.aliases.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    list.push({
      slug,
      display_name: displayName || slug,
      aliases,
      active_requirement_count: Number(rec.active_requirement_count || 0),
      active_workspace_count: Number(rec.active_workspace_count || 0),
    });
  }
  return list;
}

export async function probeLocalTeamConnection(
  home: string,
  fallbackApiOrigin: string,
  input: TeamProbeInput = {},
): Promise<TeamProbeResult> {
  const deviceId = ensureDeviceId(home);
  const current = readState(home);
  const targetOrigin =
    input.apiOrigin !== undefined && input.apiOrigin.trim()
      ? normalizeBackendOrigin(input.apiOrigin)
      : resolveApiOrigin(current, fallbackApiOrigin);
  const sameOriginAsSaved = targetOrigin === resolveApiOrigin(current, fallbackApiOrigin);
  const token = input.teamToken?.trim() || (sameOriginAsSaved ? current.team?.teamToken || "" : "");
  const member =
    input.member !== undefined
      ? normalizeMemberSlugClient(input.member)
      : current.team?.member || "";

  const probeState: ClientState = {
    ...current,
    deviceId,
    team: {
      ...(current.team ?? {}),
      enabled: true,
      apiOrigin: targetOrigin,
      ...(member ? { member } : {}),
      ...(token ? { teamToken: token } : {}),
    },
  };

  const started = Date.now();
  let healthOk = false;
  let healthError = "";
  try {
    const res = await fetch(`${targetOrigin}/health`, { signal: AbortSignal.timeout(5_000) });
    healthOk = res.ok;
    if (!res.ok) healthError = `健康检查返回 HTTP ${res.status}`;
  } catch (error) {
    healthError = error instanceof Error ? error.message : "无法连接到服务端";
  }

  let apiOk = false;
  let apiError = "";
  let members: TeamMemberBrief[] = [];
  if (healthOk) {
    try {
      const res = await fetch(`${targetOrigin}/api/members`, {
        headers: buildBackendHeaders(probeState),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { items?: unknown[] };
        apiOk = true;
        members = parseMemberBriefList(data.items);
      } else {
        const errBody = (await res.json().catch(() => null)) as { message?: string } | null;
        apiError = errBody?.message || `API 鉴权或访问失败（HTTP ${res.status}）`;
      }
    } catch (error) {
      apiError = error instanceof Error ? error.message : "无法访问团队 API";
    }
  }

  let mcpOk = false;
  let mcpToolCount = 0;
  let mcpError = "";
  if (healthOk) {
    const mcpHeaders = input.mcpToken?.trim()
      ? { Authorization: `Bearer ${input.mcpToken.trim()}` }
      : undefined;
    const discovery = await discoverMcpServerTools({
      id: "team-cwm-probe",
      name: "team-cwm",
      enabled: true,
      transport: "http",
      url: `${targetOrigin}/mcp`,
      ...(mcpHeaders ? { headers: mcpHeaders } : {}),
      approvalPolicy: "auto_readonly",
      timeoutMs: 5_000,
    });
    mcpOk = discovery.ok;
    mcpToolCount = discovery.tools.length;
    mcpError = discovery.error || "";
  }

  return {
    ok: healthOk && apiOk,
    apiOrigin: targetOrigin,
    latencyMs: Math.max(1, Date.now() - started),
    health: { ok: healthOk, ...(healthError ? { error: healthError } : {}) },
    api: {
      ok: apiOk,
      memberCount: members.length,
      members,
      ...(apiError ? { error: apiError } : {}),
    },
    mcp: {
      ok: mcpOk,
      endpoint: `${targetOrigin}/mcp`,
      toolCount: mcpToolCount,
      ...(mcpError ? { error: mcpError } : {}),
    },
  };
}

export async function probeUnownedDataCounts(
  home: string,
  targetOrigin: string,
): Promise<UnownedDataCounts> {
  const state = readState(home);
  const headers = buildBackendHeaders(state);
  const fetchCount = async (route: string): Promise<number> => {
    try {
      const res = await fetch(`${targetOrigin}${route}`, {
        headers,
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return 0;
      const body = (await res.json()) as { items?: Array<{ owner?: string | null }> };
      if (!Array.isArray(body.items)) return 0;
      return body.items.filter((item) => !String(item.owner || "").trim()).length;
    } catch {
      return 0;
    }
  };
  const [requirements, workspaces] = await Promise.all([
    fetchCount("/api/requirements?page=1&page_size=100"),
    fetchCount("/api/workspaces?page=1&page_size=100"),
  ]);
  return { requirements, workspaces, total: requirements + workspaces };
}

export async function saveLocalTeamConfig(
  home: string,
  fallbackApiOrigin: string,
  input: TeamSaveInput,
): Promise<TeamSaveResult> {
  const deviceId = ensureDeviceId(home);
  const state = readState(home);
  const existing = state.team ?? {};
  const previousEnabled = isTeamModeEnabled(state);
  const previousEffectiveOrigin = resolveApiOrigin(state, fallbackApiOrigin);
  const previousMember = existing.member || "";

  const nextApiOrigin =
    input.apiOrigin === undefined
      ? existing.apiOrigin || ""
      : normalizeBackendOrigin(input.apiOrigin);
  const tokenOriginChanged = Boolean(
    existing.teamToken && nextApiOrigin !== (existing.apiOrigin || ""),
  );
  if (tokenOriginChanged && !input.clearTeamToken && !input.teamToken?.trim()) {
    throw new Error("切换共享服务端地址时请重新填写或清除团队口令，避免把旧口令发往新地址");
  }

  const nextMember =
    input.member === undefined ? existing.member || "" : normalizeMemberSlugClient(input.member);
  if (
    previousMember &&
    input.member !== undefined &&
    nextMember !== previousMember &&
    input.allowMemberSwitch !== true
  ) {
    throw new Error(
      `成员 ID「${previousMember}」绑定后不可修改；如需改称呼请直接修改「显示名称」或「常用别名」。如需在本机切换为其他成员，请通过「切换成员」确认操作。`,
    );
  }
  const hasExplicitProfileSave =
    (input.member !== undefined && Boolean(nextMember)) ||
    (input.apiOrigin !== undefined && Boolean(nextApiOrigin));
  const nextEnabled =
    typeof input.enabled === "boolean"
      ? input.enabled
      : input.onboardingDismissed === true && !nextMember
        ? false
        : hasExplicitProfileSave
          ? true
          : previousEnabled;
  const nextDisplayName =
    input.displayName === undefined ? existing.displayName || "" : String(input.displayName).trim();
  const nextAliases =
    input.aliases === undefined
      ? (existing.aliases ?? [])
      : [...new Set(input.aliases.map((item) => String(item ?? "").trim()).filter(Boolean))].slice(
          0,
          20,
        );
  const nextImHandles: TeamImHandles =
    input.imHandles === undefined
      ? (existing.imHandles ?? {})
      : {
          wecomUserId:
            input.imHandles.wecomUserId !== undefined
              ? String(input.imHandles.wecomUserId).trim()
              : existing.imHandles?.wecomUserId || "",
          mobile:
            input.imHandles.mobile !== undefined
              ? String(input.imHandles.mobile).trim()
              : existing.imHandles?.mobile || "",
          feishuOpenId:
            input.imHandles.feishuOpenId !== undefined
              ? String(input.imHandles.feishuOpenId).trim()
              : existing.imHandles?.feishuOpenId || "",
        };
  const nextTeamToken = input.clearTeamToken
    ? ""
    : input.teamToken?.trim()
      ? input.teamToken.trim()
      : existing.teamToken || "";
  const nextOnboardingDismissed = nextMember
    ? false
    : input.onboardingDismissed !== undefined
      ? Boolean(input.onboardingDismissed)
      : Boolean(existing.onboardingDismissed);

  const nextState: ClientState = {
    ...state,
    deviceId,
    team: {
      enabled: nextEnabled,
      ...(nextApiOrigin ? { apiOrigin: nextApiOrigin } : {}),
      ...(nextMember ? { member: nextMember } : {}),
      ...(nextDisplayName ? { displayName: nextDisplayName } : {}),
      ...(nextAliases.length ? { aliases: nextAliases } : {}),
      ...(nextImHandles.wecomUserId || nextImHandles.mobile || nextImHandles.feishuOpenId
        ? { imHandles: nextImHandles }
        : {}),
      ...(nextTeamToken ? { teamToken: nextTeamToken } : {}),
      ...(nextOnboardingDismissed ? { onboardingDismissed: true } : {}),
    },
  };
  writeState(nextState, home);

  const savedState = readState(home);
  const nextEffectiveOrigin = resolveApiOrigin(savedState, fallbackApiOrigin);
  let profileSynced = false;
  let claimed: TeamClaimSummary | null = null;
  if (nextEnabled && nextMember) {
    try {
      const res = await fetch(`${nextEffectiveOrigin}/api/members/me`, {
        method: "PATCH",
        headers: buildBackendHeaders(savedState, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          display_name: nextDisplayName || nextMember,
          aliases: nextAliases,
          ...(input.imHandles !== undefined
            ? {
                im_handles: {
                  wecom_userid: savedState.team?.imHandles?.wecomUserId || "",
                  mobile: savedState.team?.imHandles?.mobile || "",
                  feishu_open_id: savedState.team?.imHandles?.feishuOpenId || "",
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      profileSynced = res.ok;
    } catch {
      profileSynced = false;
    }

    if (input.claimUnowned) {
      try {
        const claimRes = await fetch(`${nextEffectiveOrigin}/api/members/claim-unowned`, {
          method: "POST",
          headers: buildBackendHeaders(savedState),
          signal: AbortSignal.timeout(5_000),
        });
        if (claimRes.ok) {
          const claimBody = (await claimRes.json()) as Partial<TeamClaimSummary>;
          claimed = {
            member: String(claimBody.member || nextMember),
            requirements: Number(claimBody.requirements || 0),
            workspaces: Number(claimBody.workspaces || 0),
            chat_sessions: Number(claimBody.chat_sessions || 0),
            chat_attachments: Number(claimBody.chat_attachments || 0),
          };
        }
      } catch {
        claimed = null;
      }
    }
  }

  return {
    ...buildTeamPublicPayload(savedState, fallbackApiOrigin, deviceId),
    profileSynced,
    ...(claimed ? { claimed } : {}),
    enabledChanged: previousEnabled !== nextEnabled,
    memberChanged: previousMember !== nextMember,
    originChanged: previousEffectiveOrigin !== nextEffectiveOrigin,
  };
}
