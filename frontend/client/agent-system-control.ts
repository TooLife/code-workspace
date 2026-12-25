import path from "node:path";
import type { FastifyInstance } from "fastify";
import { clientBackendFetch } from "./api-client.ts";
import {
  fetchAllApiPages,
  findRequirement,
  resolveRequirementStrict,
  resolveWorkspaceStrict,
  type ReleaseDto,
  type RepositoryDto,
  type RequirementDto,
  type WorkspaceDto,
} from "./agent-tool-helpers.ts";
import type { PipelineWatcherManager } from "./pipeline-watcher.ts";
import {
  deleteLongTermMemory,
  loadLongTermMemories,
  sanitizeMcpServerForPublic,
  scanWorkspaces,
  type ChatActionProposal,
  type ChatAgentTool,
  type ClientUiEffect,
  type UpdateManager,
} from "./runtime/index.ts";
import { isDefaultDisabledSkill, isTeamOnlySkill } from "./skills/defaults.ts";
import { loadSkillRegistry } from "./skills/registry.ts";
import {
  ensureDeviceId,
  isTeamModeEnabled,
  publicState,
  readState,
  resolveDisabledSkills,
  stateDirectory,
  writeState,
  type ClientState,
} from "./state.ts";
import {
  buildTeamPublicPayload,
  probeLocalTeamConnection,
  saveLocalTeamConfig,
} from "./team-service.ts";

export type SystemControlOperation =
  | "set_team_mode"
  | "toggle_skill"
  | "toggle_agent_tool"
  | "claim_unowned_resources"
  | "handoff_action"
  | "deploy_watch_action"
  | "update_local_settings"
  | "manage_mcp_server"
  | "delete_long_term_memory"
  | "configure_version_numbering"
  | "configure_notification_channel"
  | "update_pipeline_watch_config"
  | "update_upgrade_settings"
  | "restore_archived"
  | "workspace_local_ops"
  | "clone_repository"
  | "create_release"
  | "manage_requirement_acceptance"
  | "trigger_predev_analysis";

export type SystemControlOperationMeta = {
  label: string;
  category: string;
  risk: "low" | "medium" | "high";
  href: string;
};

export const SYSTEM_CONTROL_OPERATIONS: Record<SystemControlOperation, SystemControlOperationMeta> =
  {
    set_team_mode: {
      label: "切换团队协作模式",
      category: "团队与共享",
      risk: "low",
      href: "/settings#settings-team",
    },
    toggle_skill: {
      label: "切换 Skill 启停",
      category: "Skills 管理",
      risk: "low",
      href: "/settings#settings-skills",
    },
    toggle_agent_tool: {
      label: "切换内置工具启停",
      category: "Agent 工具",
      risk: "low",
      href: "/settings#settings-tools",
    },
    claim_unowned_resources: {
      label: "认领历史无主数据",
      category: "团队与共享",
      risk: "medium",
      href: "/settings#settings-team",
    },
    handoff_action: {
      label: "处理 Agent 交付单",
      category: "协作收件箱",
      risk: "medium",
      href: "/inbox",
    },
    deploy_watch_action: {
      label: "操作部署追踪任务",
      category: "部署追踪",
      risk: "low",
      href: "/inbox?tab=watches",
    },
    update_local_settings: {
      label: "更新本机客户端设置",
      category: "本机设置",
      risk: "medium",
      href: "/settings",
    },
    manage_mcp_server: {
      label: "管理 MCP Server",
      category: "MCP 服务",
      risk: "medium",
      href: "/settings#settings-mcp",
    },
    delete_long_term_memory: {
      label: "删除本机长期记忆",
      category: "长期记忆",
      risk: "medium",
      href: "/settings#settings-memory",
    },
    configure_version_numbering: {
      label: "配置版本号自动顺延",
      category: "版本设置",
      risk: "medium",
      href: "/settings#settings-versions",
    },
    configure_notification_channel: {
      label: "配置群机器人通知渠道",
      category: "通知设置",
      risk: "medium",
      href: "/settings#settings-notifications",
    },
    update_pipeline_watch_config: {
      label: "配置 CI/CD 与 ArgoCD 联动",
      category: "流水线配置",
      risk: "low",
      href: "/settings#settings-team",
    },
    update_upgrade_settings: {
      label: "调整系统更新检查策略",
      category: "系统更新",
      risk: "low",
      href: "/settings#settings-update",
    },
    restore_archived: {
      label: "恢复已归档/取消实体",
      category: "归档中心",
      risk: "medium",
      href: "/versions/archives",
    },
    workspace_local_ops: {
      label: "执行 Workspace 本机操作",
      category: "工作台本机",
      risk: "medium",
      href: "/workspaces",
    },
    clone_repository: {
      label: "克隆仓库到本机",
      category: "代码仓库",
      risk: "low",
      href: "/repositories",
    },
    create_release: {
      label: "新建发布版本",
      category: "版本排期",
      risk: "low",
      href: "/versions",
    },
    manage_requirement_acceptance: {
      label: "管理需求验收项",
      category: "需求管理",
      risk: "low",
      href: "/requirements",
    },
    trigger_predev_analysis: {
      label: "启动需求前置影响面分析",
      category: "需求管理",
      risk: "low",
      href: "/requirements",
    },
  };

export type SystemControlToolsOptions = {
  app?: FastifyInstance;
  apiOrigin: string;
  home?: string;
  loadState: () => ClientState;
  updateManager?: UpdateManager;
  pipelineWatcher?: PipelineWatcherManager;
};

export type SystemControlExecutionContext = {
  app?: FastifyInstance;
  apiOrigin: string;
  home?: string;
  load: () => ClientState;
  updateManager?: UpdateManager;
  pipelineWatcher?: PipelineWatcherManager;
};

export type SystemControlExecutionOutcome = {
  status: "pending" | "executing" | "succeeded" | "partial_failed" | "failed";
  title?: string;
  payload?: Record<string, unknown>;
  preview?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error_message: string;
};

const NAVIGATE_ALIASES: Record<string, string> = {
  chat: "/chat",
  对话: "/chat",
  workspaces: "/workspaces",
  workbench: "/workspaces",
  工作台: "/workspaces",
  requirements: "/requirements",
  需求: "/requirements",
  versions: "/versions",
  releases: "/versions",
  版本: "/versions",
  archives: "/versions/archives",
  归档: "/versions/archives",
  repositories: "/repositories",
  repos: "/repositories",
  仓库: "/repositories",
  inbox: "/inbox",
  收件箱: "/inbox",
  watches: "/inbox?tab=watches",
  部署追踪: "/inbox?tab=watches",
  settings: "/settings",
  设置: "/settings",
  team: "/settings#settings-team",
  团队: "/settings#settings-team",
  appearance: "/settings#settings-appearance",
  外观: "/settings#settings-appearance",
  主题: "/settings#settings-appearance",
  skills: "/settings#settings-skills",
  tools: "/settings#settings-tools",
  mcp: "/settings#settings-mcp",
  notifications: "/settings#settings-notifications",
  通知: "/settings#settings-notifications",
  memory: "/settings#settings-memory",
  记忆: "/settings#settings-memory",
  update: "/settings#settings-update",
  更新: "/settings#settings-update",
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeNavigateTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/chat";
  const alias = NAVIGATE_ALIASES[trimmed.toLowerCase()] || NAVIGATE_ALIASES[trimmed];
  if (alias) return alias;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    throw new Error(`无效的站内页面路径：${trimmed}`);
  }
  return trimmed;
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function backendJson<T>(
  apiOrigin: string,
  route: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: T }> {
  const res = await clientBackendFetch(apiOrigin, route, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    body: text ? parseJsonSafe<T>(text, { message: text } as T) : ({} as T),
  };
}

async function backendJsonOrThrow<T extends { message?: string }>(
  apiOrigin: string,
  route: string,
  init: RequestInit | undefined,
  actionLabel: string,
): Promise<T> {
  const res = await backendJson<T>(apiOrigin, route, init);
  if (!res.ok) {
    throw new Error(res.body.message || `${actionLabel}（HTTP ${res.status}）`);
  }
  return res.body;
}

async function injectLocalJsonOrThrow<T extends Record<string, unknown>>(
  app: FastifyInstance | undefined,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload: Record<string, unknown> | undefined,
  actionLabel: string,
): Promise<T> {
  if (!app) {
    throw new Error(`${actionLabel}需要本机客户端路由实例支持`);
  }
  const res = await app.inject({
    method,
    url,
    ...(payload ? { payload } : {}),
  });
  const parsed = parseJsonSafe<T & { message?: string }>(res.body || "{}", {} as T);
  if (res.statusCode >= 400) {
    throw new Error(parsed.message || `${actionLabel}（HTTP ${res.statusCode}）`);
  }
  return parsed;
}

function sanitizeSystemControlParams(params: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...params };
  if (typeof copy.secret === "string" && copy.secret) copy.secret = "••••••••";
  if (typeof copy.apiKey === "string" && copy.apiKey) copy.apiKey = "••••••••";
  if (typeof copy.api_key === "string" && copy.api_key) copy.api_key = "••••••••";
  if (typeof copy.teamToken === "string" && copy.teamToken) delete copy.teamToken;
  if (typeof copy.team_token === "string" && copy.team_token) delete copy.team_token;
  if (copy.ai && typeof copy.ai === "object" && !Array.isArray(copy.ai)) {
    const aiCopy = { ...(copy.ai as Record<string, unknown>) };
    if (typeof aiCopy.apiKey === "string" && aiCopy.apiKey) aiCopy.apiKey = "••••••••";
    copy.ai = aiCopy;
  }
  return copy;
}

export function sanitizeSystemControlPayloadForPersist(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const copy = { ...payload };
  if (copy.params && typeof copy.params === "object" && !Array.isArray(copy.params)) {
    const params = { ...(copy.params as Record<string, unknown>) };
    delete params.teamToken;
    delete params.team_token;
    copy.params = params;
  }
  return copy;
}

function scrubExecutedSecrets(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...payload };
  if (copy.params && typeof copy.params === "object" && !Array.isArray(copy.params)) {
    const params = { ...(copy.params as Record<string, unknown>) };
    if (typeof params.secret === "string" && params.secret) params.secret = "";
    if (typeof params.apiKey === "string" && params.apiKey) delete params.apiKey;
    if (typeof params.api_key === "string" && params.api_key) delete params.api_key;
    if (params.ai && typeof params.ai === "object" && !Array.isArray(params.ai)) {
      const aiCopy = { ...(params.ai as Record<string, unknown>) };
      delete aiCopy.apiKey;
      params.ai = aiCopy;
    }
    copy.params = params;
  }
  return copy;
}

function toggleSkillInState(
  home: string,
  skillId: string,
  enabled: boolean,
): { id: string; name: string; enabled: boolean; previousEnabled: boolean } {
  const id = skillId.trim().replace(/^\//, "");
  if (!id) throw new Error("请指定要操作的 Skill ID");
  const doc = loadSkillRegistry(path.join(home, "skills")).get(id) ?? null;
  if (!doc) throw new Error(`未找到 Skill：${id}`);
  const state = readState(home);
  if (isTeamOnlySkill(id) && !isTeamModeEnabled(state)) {
    throw new Error(`Skill「/${id}」属于团队协作模式，请先开启团队协作模式后再启用。`);
  }
  const previousDisabled = new Set(resolveDisabledSkills(state));
  const previousEnabled = !previousDisabled.has(id);
  const disabled = new Set(state.disabledSkills ?? []);
  const enabledOverrides = new Set(state.enabledSkills ?? []);
  if (enabled) {
    disabled.delete(id);
    if (isDefaultDisabledSkill(id)) enabledOverrides.add(id);
  } else {
    enabledOverrides.delete(id);
    if (!isDefaultDisabledSkill(id)) disabled.add(id);
  }
  writeState(
    {
      ...state,
      disabledSkills: [...disabled].sort(),
      enabledSkills: [...enabledOverrides].sort(),
    },
    home,
  );
  return { id, name: doc.manifest.name, enabled, previousEnabled };
}

function toggleAgentToolInState(
  home: string,
  options: { toolName?: string; enabled?: boolean; resetAll?: boolean },
): {
  toolName: string;
  enabled: boolean;
  resetAll: boolean;
  previousDisabledTools: string[];
  disabledTools: string[];
} {
  const state = readState(home);
  const previousDisabledTools = [...(state.disabledTools ?? [])].sort();
  if (options.resetAll) {
    writeState({ ...state, disabledTools: [] }, home);
    return {
      toolName: "*",
      enabled: true,
      resetAll: true,
      previousDisabledTools,
      disabledTools: [],
    };
  }
  const name = String(options.toolName || "").trim();
  if (!name) throw new Error("请指定要启停的内置工具名称（tool_name），或传 reset_all=true");
  const enabled = options.enabled !== false;
  const disabled = new Set(previousDisabledTools);
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  const disabledTools = [...disabled].sort();
  writeState({ ...state, disabledTools }, home);
  return {
    toolName: name,
    enabled,
    resetAll: false,
    previousDisabledTools,
    disabledTools,
  };
}

async function applyTeamModeToggle(
  home: string,
  apiOrigin: string,
  enabled: boolean,
  pipelineWatcher?: PipelineWatcherManager,
) {
  const saved = await saveLocalTeamConfig(home, apiOrigin, { enabled });
  if (!saved.enabled) {
    pipelineWatcher?.dispose();
  }
  const message = saved.enabled
    ? `已开启团队协作模式${saved.member ? `（当前成员：${saved.displayName || saved.member}）` : "（待绑定成员身份）"}`
    : "已关闭团队协作模式，当前切换为本机单机模式（已填团队配置均已保留）";
  const uiEffect: ClientUiEffect = {
    type: "team_mode_changed",
    enabled: saved.enabled,
    originChanged: saved.originChanged,
    memberChanged: saved.memberChanged,
    member: saved.member,
    displayName: saved.displayName,
    effectiveApiOrigin: saved.effectiveApiOrigin,
    message,
  };
  return { saved, message, uiEffect };
}

async function readSkillsSnapshot(home: string) {
  const builtins = loadSkillRegistry();
  const merged = loadSkillRegistry(path.join(home, "skills"));
  const state = readState(home);
  const teamEnabled = isTeamModeEnabled(state);
  const disabledSet = new Set(resolveDisabledSkills(state));
  const items = [...merged.values()]
    .filter((doc) => teamEnabled || !isTeamOnlySkill(doc.manifest.id))
    .map((doc) => ({
      id: doc.manifest.id,
      name: doc.manifest.name,
      mode: doc.manifest.mode,
      source: doc.source,
      is_builtin: builtins.has(doc.manifest.id),
      team_only: isTeamOnlySkill(doc.manifest.id),
      enabled: !disabledSet.has(doc.manifest.id),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    total: items.length,
    enabled_count: items.filter((item) => item.enabled).length,
    items,
  };
}

async function readSystemStateSection(
  options: SystemControlToolsOptions,
  section: string,
): Promise<{ summary: string; data: Record<string, unknown> }> {
  const home = options.home || stateDirectory();
  const state = options.loadState();
  const deviceId = ensureDeviceId(home);
  const team = buildTeamPublicPayload(state, options.apiOrigin, deviceId);

  if (section === "team") {
    let members: unknown[] = [];
    if (team.enabled) {
      const membersRes = await backendJson<{ items?: unknown[] }>(
        options.apiOrigin,
        "/api/members",
      ).catch(() => null);
      if (membersRes?.ok && Array.isArray(membersRes.body.items)) {
        members = membersRes.body.items;
      }
    }
    return {
      summary: team.enabled
        ? `团队协作已开启（成员：${team.displayName || team.member || "未绑定"}，服务端：${team.effectiveApiOrigin}）`
        : "团队协作当前已关闭（本机单机模式）",
      data: { team, members },
    };
  }

  if (section === "settings") {
    const pub = publicState(state, home);
    return {
      summary: `已读取本机设置（工作目录：${pub.root || "未配置"}，模型：${pub.ai?.model || "未配置"}）`,
      data: {
        settings: pub,
        mounted_workspace_count: Object.keys(state.mounts).length,
      },
    };
  }

  if (section === "skills") {
    const skills = await readSkillsSnapshot(home);
    return {
      summary: `共 ${skills.total} 个可见 Skill，已启用 ${skills.enabled_count} 个`,
      data: { team_enabled: team.enabled, ...skills },
    };
  }

  if (section === "tools") {
    if (options.app) {
      const catalog = await injectLocalJsonOrThrow<{
        items?: Array<{ name: string; label: string; category: string; enabled: boolean }>;
        disabledTools?: string[];
        summary?: Record<string, unknown>;
      }>(options.app, "GET", "/local/agent/tools", undefined, "读取内置工具目录失败").catch(
        () => null,
      );
      if (catalog) {
        return {
          summary: `内置工具目录读取成功，当前已停用 ${(catalog.disabledTools ?? []).length} 个工具`,
          data: {
            disabled_tools: catalog.disabledTools ?? [],
            summary: catalog.summary ?? {},
            items: (catalog.items ?? []).map((item) => ({
              name: item.name,
              label: item.label,
              category: item.category,
              enabled: item.enabled,
            })),
          },
        };
      }
    }
    const disabledTools = [...(state.disabledTools ?? [])].sort();
    return {
      summary: `当前已停用 ${disabledTools.length} 个主对话内置工具`,
      data: { disabled_tools: disabledTools },
    };
  }

  if (section === "mcp") {
    const servers = (state.mcpServers ?? []).map((s) => sanitizeMcpServerForPublic(s));
    return {
      summary: `本机已配置 ${servers.length} 个 MCP Server`,
      data: { total: servers.length, items: servers },
    };
  }

  if (section === "notifications") {
    const res = await backendJson<unknown[]>(options.apiOrigin, "/api/notifications").catch(
      () => null,
    );
    const items = res?.ok && Array.isArray(res.body) ? res.body : [];
    return {
      summary: `当前已配置 ${items.length} 条群通知渠道`,
      data: { total: items.length, items },
    };
  }

  if (section === "version_numbering") {
    const data = await backendJsonOrThrow<Record<string, unknown>>(
      options.apiOrigin,
      "/api/settings/version-numbering",
      undefined,
      "读取版本号设置失败",
    );
    return {
      summary: `版本号自动顺延当前${data.enabled ? `已开启（起始版本 ${String(data.start_version || data.baseline || "")}）` : "已关闭"}`,
      data,
    };
  }

  if (section === "pipeline_watch") {
    const active = options.pipelineWatcher?.listActive() ?? [];
    return {
      summary: `流水线追踪配置已读取，当前活跃追踪 ${active.length} 项`,
      data: {
        config: state.pipelineWatch ?? {},
        active_watches: active,
      },
    };
  }

  if (section === "archives") {
    const [reqs, workspaces, releases] = await Promise.all([
      fetchAllApiPages<RequirementDto>(options.apiOrigin, "/api/archive/requirements").catch(
        () => [],
      ),
      fetchAllApiPages<WorkspaceDto>(options.apiOrigin, "/api/archive/workspaces").catch(() => []),
      fetchAllApiPages<ReleaseDto>(options.apiOrigin, "/api/releases?include_archived=true").catch(
        () => [],
      ),
    ]);
    const archivedReleases = releases.filter((item) => Boolean(item.archived_at));
    return {
      summary: `归档中心共有 ${reqs.length} 条需求、${workspaces.length} 个 Workspace、${archivedReleases.length} 个版本`,
      data: {
        requirements: reqs.slice(0, 30).map((r) => ({
          id: r.id,
          key: r.key,
          title: r.title,
          cancelled_at: r.cancelled_at ?? null,
        })),
        workspaces: workspaces.slice(0, 30).map((w) => ({
          id: w.id,
          slug: w.slug,
          description: w.description,
          archived_at: w.archived_at,
        })),
        releases: archivedReleases.slice(0, 30).map((rel) => ({
          id: rel.id,
          name: rel.name,
          release_date: rel.release_date,
          archived_at: rel.archived_at,
        })),
      },
    };
  }

  if (section === "update") {
    const status = options.updateManager ? await options.updateManager.getStatus() : null;
    return {
      summary: status
        ? `当前版本 v${status.currentVersion}，检查状态：${status.checkState}${status.hasUpdate && status.latestRelease?.tagName ? `（发现新版本 ${status.latestRelease.tagName}）` : ""}`
        : "未启用更新管理器",
      data: { status },
    };
  }

  if (section === "discovered_workspaces") {
    if (options.app) {
      const discovered = await injectLocalJsonOrThrow<{ items?: unknown[] }>(
        options.app,
        "GET",
        "/local/discovered-workspaces",
        undefined,
        "扫描未登记本机目录失败",
      );
      const items = discovered.items ?? [];
      return {
        summary: `扫描到 ${items.length} 个尚未登记的本机工作台目录`,
        data: { total: items.length, items },
      };
    }
    const scanned = state.root ? scanWorkspaces(state.root) : [];
    return {
      summary: `扫描到 ${scanned.length} 个本机工作台目录`,
      data: { total: scanned.length, items: scanned },
    };
  }

  if (section === "memories") {
    const memories = loadLongTermMemories(home);
    return {
      summary: `本机已保存 ${memories.length} 条跨会话长期记忆`,
      data: {
        total: memories.length,
        items: memories.map((m) => ({
          id: m.id,
          kind: m.kind,
          title: m.title,
          content: m.content,
          pinned: Boolean(m.pinned),
          hitCount: m.hitCount,
        })),
      },
    };
  }

  // Default: "overview"
  const [skills, notificationsRes, versionRes, updateStatus] = await Promise.all([
    readSkillsSnapshot(home),
    backendJson<unknown[]>(options.apiOrigin, "/api/notifications").catch(() => null),
    backendJson<Record<string, unknown>>(
      options.apiOrigin,
      "/api/settings/version-numbering",
    ).catch(() => null),
    options.updateManager ? options.updateManager.getStatus().catch(() => null) : null,
  ]);
  const memories = loadLongTermMemories(home);
  const pub = publicState(state, home);
  return {
    summary: `系统总览：团队协作${team.enabled ? `已开启（${team.displayName || team.member || "未绑定"}）` : "已关闭（单机模式）"} · Skills ${skills.enabled_count}/${skills.total} · MCP ${(state.mcpServers ?? []).length} 个`,
    data: {
      team: {
        enabled: team.enabled,
        member: team.member,
        display_name: team.displayName,
        effective_api_origin: team.effectiveApiOrigin,
        default_api_origin: team.defaultApiOrigin,
        team_token_set: team.teamTokenSet,
      },
      local_settings: {
        root: pub.root,
        git: pub.git,
        ai_model: pub.ai?.model || "",
        ai_configured: Boolean(pub.ai?.baseUrl && pub.ai?.model && pub.ai?.apiKeySet),
        mounted_workspace_count: Object.keys(state.mounts).length,
      },
      skills: { total: skills.total, enabled_count: skills.enabled_count },
      tools: { disabled_count: (state.disabledTools ?? []).length },
      mcp_servers_count: (state.mcpServers ?? []).length,
      notifications_count:
        notificationsRes?.ok && Array.isArray(notificationsRes.body)
          ? notificationsRes.body.length
          : 0,
      version_numbering: versionRes?.ok
        ? {
            enabled: Boolean(versionRes.body.enabled),
            start_version: versionRes.body.start_version ?? versionRes.body.baseline ?? "",
          }
        : null,
      active_deploy_watches: options.pipelineWatcher?.listActive().length ?? 0,
      long_term_memories_count: memories.length,
      update: updateStatus
        ? {
            current_version: updateStatus.currentVersion,
            latest_version: updateStatus.latestRelease?.tagName || "",
            has_update: updateStatus.hasUpdate,
            check_state: updateStatus.checkState,
          }
        : null,
    },
  };
}

async function resolveRepositoryStrict(apiOrigin: string, ref: string): Promise<RepositoryDto> {
  const token = ref.trim().toLowerCase();
  if (!token) throw new Error("请指定仓库别名或 ID");
  const repos = await fetchAllApiPages<RepositoryDto>(apiOrigin, "/api/repositories");
  const exact = repos.find(
    (item) => item.id.toLowerCase() === token || item.alias.toLowerCase() === token,
  );
  if (exact) return exact;
  const fuzzy = repos.filter((item) => item.alias.toLowerCase().includes(token));
  if (fuzzy.length === 1) return fuzzy[0]!;
  if (fuzzy.length > 1) {
    throw new Error(
      `匹配到多个仓库（${fuzzy.map((r) => r.alias).join("、")}），请提供完整仓库别名`,
    );
  }
  throw new Error(`未找到已登记仓库：${ref}`);
}

async function buildSystemControlProposal(
  options: SystemControlToolsOptions,
  operation: SystemControlOperation,
  params: Record<string, unknown>,
  customSummary?: string,
): Promise<ChatActionProposal> {
  const meta = SYSTEM_CONTROL_OPERATIONS[operation];
  const home = options.home || stateDirectory();
  const state = options.loadState();
  const changes: Array<{ label: string; before: string; after: string }> = [];
  let title = meta.label;
  let riskNote = "";
  let href = meta.href;
  const resolvedParams: Record<string, unknown> = { ...params };

  if (operation === "set_team_mode") {
    const nextEnabled = Boolean(params.enabled);
    const currentEnabled = isTeamModeEnabled(state);
    title = nextEnabled ? "开启团队协作模式" : "关闭团队协作模式";
    changes.push({
      label: "团队协作模式",
      before: currentEnabled ? "已开启" : "已关闭（单机模式）",
      after: nextEnabled ? "开启" : "关闭（本机单机模式）",
    });
    if (!nextEnabled) {
      riskNote =
        "关闭后将回退到本机单机视图并停止部署追踪轮询，已填写的成员与共享地址配置会完整保留。";
    }
  } else if (operation === "claim_unowned_resources") {
    const member = state.team?.member || "";
    if (!member) throw new Error("当前尚未绑定本机成员标识，请先配置成员身份后再认领无主数据");
    title = `认领历史无主数据到 ${state.team?.displayName || member}`;
    changes.push({
      label: "认领归属成员",
      before: "历史无主记录",
      after: `${state.team?.displayName || member} (${member})`,
    });
  } else if (operation === "handoff_action") {
    const handoffId = String(params.handoff_id || params.id || "").trim();
    const action = String(params.action || "").trim();
    if (!handoffId) throw new Error("缺少交付单 ID（handoff_id）");
    if (
      !["accept_and_prepare", "accept", "reject", "complete", "deliver", "cancel"].includes(action)
    ) {
      throw new Error(`不支持的交付单操作：${action}`);
    }
    resolvedParams.handoff_id = handoffId;
    resolvedParams.action = action;
    const labelMap: Record<string, string> = {
      accept_and_prepare: "签收交付单并写入本机 .cwm-handoff.md",
      accept: "签收交付单",
      reject: "打回交付单",
      complete: "标记交付单完成",
      deliver: "立即交付（跳过等待部署）",
      cancel: "取消交付单",
    };
    title = labelMap[action] || meta.label;
    changes.push({ label: "交付单 ID", before: handoffId, after: labelMap[action] || action });
  } else if (operation === "deploy_watch_action") {
    const watchId = String(params.watch_id || params.id || "").trim();
    const action = String(params.action || "").trim();
    if (!watchId) throw new Error("缺少部署追踪 ID（watch_id）");
    if (action !== "probe" && action !== "stop") {
      throw new Error("部署追踪操作仅支持 probe（立即探测）或 stop（停止追踪）");
    }
    resolvedParams.watch_id = watchId;
    resolvedParams.action = action;
    title = action === "probe" ? "立即探测部署状态" : "停止部署追踪任务";
    changes.push({
      label: "追踪任务",
      before: watchId,
      after: action === "probe" ? "立即探测 CI/CD 与 ArgoCD" : "停止轮询并取消追踪",
    });
  } else if (operation === "update_local_settings") {
    if (typeof params.root === "string") {
      changes.push({ label: "本机工作目录", before: state.root || "未配置", after: params.root });
    }
    if (typeof params.git === "string") {
      changes.push({
        label: "Git 可执行路径",
        before: state.git || "git",
        after: params.git || "git",
      });
    }
    if (params.tools && typeof params.tools === "object") {
      changes.push({
        label: "本地工具命令",
        before: Object.keys(state.tools || {}).join(", ") || "默认",
        after: Object.keys(params.tools as Record<string, unknown>).join(", "),
      });
    }
    if (params.ai && typeof params.ai === "object") {
      const nextAi = params.ai as Record<string, unknown>;
      if (nextAi.baseUrl !== undefined) {
        changes.push({
          label: "AI 网关地址",
          before: state.ai?.baseUrl || "未配置",
          after: String(nextAi.baseUrl || ""),
        });
      }
      if (nextAi.model !== undefined) {
        changes.push({
          label: "默认 AI 模型",
          before: state.ai?.model || "未配置",
          after: String(nextAi.model || ""),
        });
      }
      if (typeof nextAi.apiKey === "string" && nextAi.apiKey.trim()) {
        changes.push({
          label: "AI API Key",
          before: state.ai?.apiKey ? "已配置" : "未配置",
          after: "••••••••",
        });
      }
    }
    if (params.aiRouting && typeof params.aiRouting === "object") {
      changes.push({
        label: "多模型分级路由",
        before: JSON.stringify(state.aiRouting || {}),
        after: JSON.stringify(params.aiRouting),
      });
    }
    if (changes.length === 0) {
      throw new Error("请至少提供一项待修改的本机设置（root / git / tools / ai / aiRouting）");
    }
  } else if (operation === "manage_mcp_server") {
    const id = String(params.id || "").trim();
    const action = String(params.action || "").trim();
    if (!id) throw new Error("缺少 MCP Server ID");
    if (!["enable", "disable", "delete"].includes(action)) {
      throw new Error("MCP 管理操作仅支持 enable / disable / delete");
    }
    const existing = (state.mcpServers ?? []).find((item) => item.id === id);
    if (!existing) throw new Error(`未找到已配置的 MCP Server：${id}`);
    title =
      action === "delete"
        ? `删除 MCP Server：${existing.name}`
        : `${action === "enable" ? "启用" : "停用"} MCP Server：${existing.name}`;
    changes.push({
      label: `MCP · ${existing.name}`,
      before: existing.enabled ? "已启用" : "已停用",
      after: action === "delete" ? "永久删除" : action === "enable" ? "启用" : "停用",
    });
    if (action === "delete") {
      riskNote = "删除后该 MCP Server 提供的外部工具将从本机移除，后续如需使用需重新配置。";
    }
  } else if (operation === "delete_long_term_memory") {
    const id = String(params.id || "").trim();
    if (!id) throw new Error("缺少长期记忆 ID");
    const memories = loadLongTermMemories(home);
    const target = memories.find((item) => item.id === id);
    if (!target) throw new Error(`未找到长期记忆：${id}`);
    title = `删除长期记忆：${target.title}`;
    changes.push({ label: target.title, before: target.content.slice(0, 80), after: "删除" });
  } else if (operation === "configure_version_numbering") {
    const current = await backendJsonOrThrow<Record<string, unknown>>(
      options.apiOrigin,
      "/api/settings/version-numbering",
      undefined,
      "读取当前版本号配置失败",
    );
    const nextEnabled =
      params.enabled !== undefined ? Boolean(params.enabled) : Boolean(current.enabled);
    const nextStart = String(
      params.start_version ?? params.baseline ?? current.start_version ?? current.baseline ?? "",
    ).trim();
    const previewParams = new URLSearchParams();
    previewParams.set("enabled", String(nextEnabled));
    if (nextStart) previewParams.set("start_version", nextStart);
    const previewRes = await backendJson<{ summary?: string; items?: unknown[] }>(
      options.apiOrigin,
      `/api/settings/version-numbering/preview?${previewParams.toString()}`,
    ).catch(() => null);
    title = nextEnabled ? `配置版本号顺延（起始 ${nextStart || "默认"}）` : "关闭版本号自动顺延";
    changes.push({
      label: "版本号自动顺延",
      before: `${current.enabled ? "已开启" : "已关闭"}${current.start_version ? ` · ${String(current.start_version)}` : ""}`,
      after: `${nextEnabled ? "开启" : "关闭"}${nextStart ? ` · ${nextStart}` : ""}`,
    });
    if (previewRes?.ok && previewRes.body.summary) {
      riskNote = previewRes.body.summary;
    }
  } else if (operation === "configure_notification_channel") {
    const action = params.action === "delete" ? "delete" : "upsert";
    const purpose = String(params.purpose || "team").trim();
    if (!["plan", "review", "team"].includes(purpose)) {
      throw new Error("通知用途 purpose 仅支持 plan / review / team");
    }
    resolvedParams.action = action;
    resolvedParams.purpose = purpose;
    title = action === "delete" ? `删除 ${purpose} 群通知机器人` : `配置 ${purpose} 群通知机器人`;
    changes.push({
      label: `渠道用途 (${purpose})`,
      before: "当前配置",
      after:
        action === "delete"
          ? "清空该用途渠道"
          : `${String(params.platform || "wecom")} · ${String(params.webhook || "").slice(0, 48)}`,
    });
  } else if (operation === "update_pipeline_watch_config") {
    changes.push({
      label: "CI/CD 与 ArgoCD 配置",
      before: `CI=${state.pipelineWatch?.ciMcpServerId || "未绑定"} / Argo=${state.pipelineWatch?.argoMcpServerId || "未绑定"}`,
      after: `CI=${String(params.ciMcpServerId ?? state.pipelineWatch?.ciMcpServerId ?? "未绑定")} / Argo=${String(params.argoMcpServerId ?? state.pipelineWatch?.argoMcpServerId ?? "未绑定")}`,
    });
  } else if (operation === "update_upgrade_settings") {
    changes.push({
      label: "自动检查更新",
      before: state.updater?.autoCheck === false ? "关闭" : "开启",
      after:
        params.autoCheck !== undefined
          ? params.autoCheck
            ? "开启"
            : "关闭"
          : state.updater?.autoCheck === false
            ? "关闭"
            : "开启",
    });
  } else if (operation === "restore_archived") {
    const entityType = String(params.entity_type || "").trim();
    const ref = String(
      params.id || params.ref || params.key || params.slug || params.name || "",
    ).trim();
    if (!["requirement", "workspace", "release"].includes(entityType)) {
      throw new Error("entity_type 仅支持 requirement / workspace / release");
    }
    if (!ref) throw new Error("请指定要恢复的归档实体 ID、编号或名称");
    let resolvedId = ref;
    let display = ref;
    if (entityType === "requirement") {
      const reqs = await fetchAllApiPages<RequirementDto>(
        options.apiOrigin,
        "/api/archive/requirements",
      );
      const found = findRequirement(reqs, ref);
      if (!found) throw new Error(`归档需求中未找到：${ref}`);
      resolvedId = found.id;
      display = `${found.key} ${found.title}`;
      href = `/requirements/${found.id}`;
    } else if (entityType === "workspace") {
      const list = await fetchAllApiPages<WorkspaceDto>(
        options.apiOrigin,
        "/api/archive/workspaces",
      );
      const token = ref.toLowerCase();
      const found = list.find(
        (w) => w.id.toLowerCase() === token || w.slug.toLowerCase() === token,
      );
      if (!found) throw new Error(`归档 Workspace 中未找到：${ref}`);
      resolvedId = found.id;
      display = found.slug;
      href = `/workspaces/${found.id}`;
    } else {
      const list = await fetchAllApiPages<ReleaseDto>(
        options.apiOrigin,
        "/api/releases?include_archived=true",
      );
      const token = ref.toLowerCase();
      const found = list.find(
        (rel) =>
          Boolean(rel.archived_at) &&
          (rel.id.toLowerCase() === token || rel.name.toLowerCase() === token),
      );
      if (!found) throw new Error(`已归档版本中未找到：${ref}`);
      resolvedId = found.id;
      display = found.name;
      href = "/versions";
    }
    resolvedParams.entity_type = entityType;
    resolvedParams.id = resolvedId;
    resolvedParams.display = display;
    title = `恢复已归档实体：${display}`;
    changes.push({ label: display, before: "已归档 / 已取消", after: "恢复至活跃列表" });
  } else if (operation === "workspace_local_ops") {
    const action = String(params.action || "").trim();
    if (!["materialize", "apply", "recognize", "merge"].includes(action)) {
      throw new Error(
        "workspace_local_ops 的 action 仅支持 materialize / apply / recognize / merge",
      );
    }
    if (action === "recognize") {
      const directory = String(params.directory || "").trim();
      if (!directory) throw new Error("recognize 操作需要本机目录路径 directory");
      title = `登记本机工作台目录`;
      changes.push({ label: "本机目录", before: "未登记", after: directory });
    } else {
      const wsRef = String(params.workspace || params.workspace_id || "").trim();
      const allWorkspaces = await fetchAllApiPages<WorkspaceDto>(
        options.apiOrigin,
        "/api/workspaces",
      );
      const ws = resolveWorkspaceStrict(allWorkspaces, wsRef, "执行本机操作");
      resolvedParams.workspace_id = ws.id;
      resolvedParams.workspace_slug = ws.slug;
      href = `/workspaces/${ws.id}`;
      if (action === "materialize") {
        title = `挂载 Workspace 到本机：${ws.slug}`;
        changes.push({
          label: ws.slug,
          before: state.mounts[ws.id] ? "已挂载" : "虚拟 / 未挂载",
          after: "本机创建 worktree 并挂载",
        });
      } else if (action === "apply") {
        title = `同步本机 Workspace 副本：${ws.slug}`;
        changes.push({
          label: ws.slug,
          before: "可能存在配置差异",
          after: "按服务端定义同步本机副本",
        });
      } else {
        const repoRef = String(params.repository || params.repository_id || "").trim();
        const repo = await resolveRepositoryStrict(options.apiOrigin, repoRef);
        const target = params.target === "staging" ? "staging" : "test";
        resolvedParams.repository_id = repo.id;
        resolvedParams.repository_alias = repo.alias;
        resolvedParams.target = target;
        title = `合入 ${repo.alias} 到 ${target} 分支`;
        changes.push({
          label: `${ws.slug} / ${repo.alias}`,
          before: String(params.branch || "当前工作分支"),
          after: `合入 ${target}${params.auto_watch ? "（自动开启部署追踪）" : ""}`,
        });
        riskNote = `该操作将在本机执行 Git 合并并推送至远程 ${target} 分支，请确认代码已提交且无冲突。`;
      }
    }
  } else if (operation === "clone_repository") {
    const repo = await resolveRepositoryStrict(
      options.apiOrigin,
      String(params.repository || params.repository_id || ""),
    );
    resolvedParams.repository_id = repo.id;
    resolvedParams.repository_alias = repo.alias;
    title = `克隆仓库到本机：${repo.alias}`;
    changes.push({
      label: repo.alias,
      before: state.repositoryPaths[repo.id]
        ? `已存在：${state.repositoryPaths[repo.id]}`
        : "未克隆",
      after: `克隆 ${repo.remote_url || ""}`,
    });
  } else if (operation === "create_release") {
    const name = String(params.name || "").trim();
    const releaseDate = String(params.release_date || "").trim();
    title = `新建发布版本${name ? `：${name}` : releaseDate ? `（${releaseDate}）` : ""}`;
    changes.push({
      label: "发布版本",
      before: "新建",
      after: [name || "自动顺延版本号", releaseDate || "待定日期"].join(" · "),
    });
  } else if (operation === "manage_requirement_acceptance") {
    const reqRef = String(params.requirement || params.requirement_id || "").trim();
    const allRequirements = await fetchAllApiPages<RequirementDto>(
      options.apiOrigin,
      "/api/requirements",
    );
    const req = resolveRequirementStrict(allRequirements, reqRef, "管理验收项");
    const action = params.action === "replace" ? "replace" : "add";
    const items = Array.isArray(params.items)
      ? params.items.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    if (items.length === 0) throw new Error("请提供至少一条验收项文本（items）");
    resolvedParams.requirement_id = req.id;
    resolvedParams.requirement_key = req.key;
    resolvedParams.action = action;
    resolvedParams.items = items;
    href = `/requirements/${req.id}`;
    title = `${action === "add" ? "新增" : "更新"}需求 ${req.key} 验收项（${items.length} 条）`;
    changes.push({
      label: `${req.key} 验收项`,
      before: `${(req.acceptance_items ?? []).length} 条`,
      after: action === "add" ? `追加 ${items.length} 条` : `替换为 ${items.length} 条`,
    });
  } else if (operation === "trigger_predev_analysis") {
    const reqRef = String(params.requirement || params.requirement_id || "").trim();
    const allRequirements = await fetchAllApiPages<RequirementDto>(
      options.apiOrigin,
      "/api/requirements",
    );
    const req = resolveRequirementStrict(allRequirements, reqRef, "启动前置影响面分析");
    resolvedParams.requirement_id = req.id;
    resolvedParams.requirement_key = req.key;
    href = `/requirements/${req.id}`;
    title = `启动需求 ${req.key} 前置影响面分析`;
    changes.push({
      label: `${req.key} ${req.title}`,
      before: "待分析",
      after: "后台执行代码影响面分析并回写报告",
    });
  }

  return {
    intent: "system_control",
    title,
    payload: {
      operation,
      params: resolvedParams,
    },
    preview: {
      operation,
      operation_label: meta.label,
      category: meta.category,
      summary: customSummary?.trim() || title,
      changes,
      risk_level: meta.risk,
      ...(riskNote ? { risk_note: riskNote } : {}),
      href,
      sanitized_params: sanitizeSystemControlParams(resolvedParams),
    },
  };
}

export async function executeSystemControlAction(
  ctx: SystemControlExecutionContext,
  input: {
    payload: Record<string, unknown>;
    preview: Record<string, unknown>;
  },
): Promise<SystemControlExecutionOutcome> {
  const home = ctx.home || stateDirectory();
  const operation = String(input.payload?.operation || "") as SystemControlOperation;
  const params = asRecord(input.payload?.params);
  const meta = SYSTEM_CONTROL_OPERATIONS[operation];
  if (!meta) {
    throw new Error(`不支持的系统控制操作：${String(operation || "(空)")}`);
  }

  const cleanPayload = scrubExecutedSecrets(input.payload);

  if (operation === "set_team_mode") {
    const enabled = Boolean(params.enabled);
    const { saved, message, uiEffect } = await applyTeamModeToggle(
      home,
      ctx.apiOrigin,
      enabled,
      ctx.pipelineWatcher,
    );
    return {
      status: "succeeded",
      title: enabled ? "已开启团队协作模式" : "已关闭团队协作模式",
      payload: cleanPayload,
      result: {
        operation,
        summary: message,
        enabled: saved.enabled,
        member: saved.member,
        display_name: saved.displayName,
        effective_api_origin: saved.effectiveApiOrigin,
        origin_changed: saved.originChanged,
        member_changed: saved.memberChanged,
        client_effects: [uiEffect],
        href: "/settings#settings-team",
        label: "前往团队与共享设置",
      },
      error_message: "",
    };
  }

  if (operation === "toggle_skill") {
    const skillId = String(params.skill_id || params.id || "").trim();
    const enabled = Boolean(params.enabled);
    const toggled = toggleSkillInState(home, skillId, enabled);
    const msg = `已${enabled ? "启用" : "停用"} Skill /${toggled.id}（${toggled.name}）`;
    return {
      status: "succeeded",
      title: msg,
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        skill_id: toggled.id,
        enabled: toggled.enabled,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["agent-skills", "skill-catalog", "agent-context-meta"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-skills",
        label: "前往 Skills 管理",
      },
      error_message: "",
    };
  }

  if (operation === "toggle_agent_tool") {
    const toggled = toggleAgentToolInState(home, {
      toolName: typeof params.tool_name === "string" ? params.tool_name : undefined,
      enabled: params.enabled !== undefined ? Boolean(params.enabled) : undefined,
      resetAll: Boolean(params.reset_all),
    });
    const msg = toggled.resetAll
      ? "已恢复启用全部内置 Agent 工具"
      : `已${toggled.enabled ? "启用" : "停用"}内置工具 ${toggled.toolName}`;
    return {
      status: "succeeded",
      title: msg,
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        tool_name: toggled.toolName,
        enabled: toggled.enabled,
        disabled_tools: toggled.disabledTools,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["agent-tools-catalog", "agent-context-meta"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-tools",
        label: "前往 Agent 工具管理",
      },
      error_message: "",
    };
  }

  if (operation === "claim_unowned_resources") {
    const claimed = await backendJsonOrThrow<Record<string, unknown>>(
      ctx.apiOrigin,
      "/api/members/claim-unowned",
      { method: "POST", body: "{}" },
      "认领历史无主数据失败",
    );
    const msg = `已将历史无主数据认领到 ${String(claimed.member || "当前成员")}`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        claimed,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["requirements", "workspaces", "chat-sessions", "members", "local-team"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-team",
        label: "查看团队与共享",
      },
      error_message: "",
    };
  }

  if (operation === "handoff_action") {
    const handoffId = String(params.handoff_id || params.id || "").trim();
    const action = String(params.action || "").trim();
    if (!handoffId) throw new Error("缺少交付单 ID");
    let data: Record<string, unknown>;
    if (action === "accept_and_prepare") {
      data = await injectLocalJsonOrThrow<Record<string, unknown>>(
        ctx.app,
        "POST",
        `/local/handoffs/${encodeURIComponent(handoffId)}/accept-and-prepare`,
        {
          ...(typeof params.target_workspace_id === "string" && params.target_workspace_id
            ? { targetWorkspaceId: params.target_workspace_id }
            : {}),
          ...(typeof params.note === "string" ? { note: params.note } : {}),
          notifyGroup: params.notify_group !== false,
        },
        "签收交付单并准备本机简报失败",
      );
    } else {
      data = await backendJsonOrThrow<Record<string, unknown>>(
        ctx.apiOrigin,
        `/api/handoffs/${encodeURIComponent(handoffId)}/action`,
        {
          method: "PATCH",
          body: JSON.stringify({
            action,
            note: typeof params.note === "string" ? params.note : "",
            ...(typeof params.target_workspace_id === "string" && params.target_workspace_id
              ? { target_workspace_id: params.target_workspace_id }
              : {}),
            notify_group: params.notify_group !== false,
          }),
        },
        "操作交付单失败",
      );
    }
    const msg = `交付单操作（${action}）已完成`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["handoffs", "handoff-summary"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/inbox",
        label: "前往协作收件箱",
      },
      error_message: "",
    };
  }

  if (operation === "deploy_watch_action") {
    const watchId = String(params.watch_id || params.id || "").trim();
    const action = params.action === "stop" ? "stop" : "probe";
    if (!watchId) throw new Error("缺少部署追踪 ID");
    const data =
      action === "stop"
        ? ctx.pipelineWatcher
          ? await ctx.pipelineWatcher.stopWatch(watchId)
          : await injectLocalJsonOrThrow<Record<string, unknown>>(
              ctx.app,
              "POST",
              `/local/pipeline-watch/${encodeURIComponent(watchId)}/stop`,
              {},
              "停止部署追踪失败",
            )
        : ctx.pipelineWatcher
          ? await ctx.pipelineWatcher.probeOnce(watchId)
          : await injectLocalJsonOrThrow<Record<string, unknown>>(
              ctx.app,
              "POST",
              `/local/pipeline-watch/${encodeURIComponent(watchId)}/probe`,
              {},
              "探测部署状态失败",
            );
    const msg = action === "stop" ? "已停止该部署追踪任务" : "已完成一次 CI/CD 与 ArgoCD 实时探测";
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["deploy-watches", "pipeline-watch-config"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/inbox?tab=watches",
        label: "查看部署追踪",
      },
      error_message: "",
    };
  }

  if (operation === "update_local_settings") {
    const updated = await injectLocalJsonOrThrow<Record<string, unknown>>(
      ctx.app,
      "PATCH",
      "/local/settings",
      params,
      "保存本机客户端设置失败",
    );
    const msg = "本机客户端设置已保存并生效";
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        settings: updated,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["local-settings", "agent-context-meta", "local-mounts"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings",
        label: "前往设置页查看",
      },
      error_message: "",
    };
  }

  if (operation === "manage_mcp_server") {
    const id = String(params.id || "").trim();
    const action = String(params.action || "").trim();
    if (!id) throw new Error("缺少 MCP Server ID");
    if (action === "delete") {
      if (ctx.app) {
        const res = await ctx.app.inject({
          method: "DELETE",
          url: `/local/mcp/servers/${encodeURIComponent(id)}`,
        });
        if (res.statusCode >= 400) {
          throw new Error(`删除 MCP Server 失败（HTTP ${res.statusCode}）`);
        }
      } else {
        const state = readState(home);
        writeState(
          { ...state, mcpServers: (state.mcpServers ?? []).filter((item) => item.id !== id) },
          home,
        );
      }
    } else {
      const enabled = action === "enable";
      if (ctx.app) {
        await injectLocalJsonOrThrow<Record<string, unknown>>(
          ctx.app,
          "PUT",
          `/local/mcp/servers/${encodeURIComponent(id)}`,
          { enabled },
          "更新 MCP Server 状态失败",
        );
      } else {
        const state = readState(home);
        writeState(
          {
            ...state,
            mcpServers: (state.mcpServers ?? []).map((item) =>
              item.id === id ? { ...item, enabled } : item,
            ),
          },
          home,
        );
      }
    }
    const msg =
      action === "delete"
        ? `已删除 MCP Server：${id}`
        : `已${action === "enable" ? "启用" : "停用"} MCP Server：${id}`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        id,
        action,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["mcp-servers", "agent-context-meta"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-mcp",
        label: "前往 MCP 管理",
      },
      error_message: "",
    };
  }

  if (operation === "delete_long_term_memory") {
    const id = String(params.id || "").trim();
    if (!id) throw new Error("缺少长期记忆 ID");
    const removed = deleteLongTermMemory(home, id);
    if (!removed) throw new Error(`未找到长期记忆：${id}`);
    const msg = `已删除长期记忆 ${id}`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        id,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["agent-memories"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-memory",
        label: "前往长期记忆管理",
      },
      error_message: "",
    };
  }

  if (operation === "configure_version_numbering") {
    const body: Record<string, unknown> = {};
    if (params.enabled !== undefined) body.enabled = Boolean(params.enabled);
    if (typeof params.start_version === "string" && params.start_version.trim()) {
      body.start_version = params.start_version.trim();
    } else if (typeof params.baseline === "string" && params.baseline.trim()) {
      body.baseline = params.baseline.trim();
    }
    const updated = await backendJsonOrThrow<Record<string, unknown>>(
      ctx.apiOrigin,
      "/api/settings/version-numbering",
      { method: "PUT", body: JSON.stringify(body) },
      "保存版本号设置失败",
    );
    const msg = updated.enabled
      ? `已开启版本号顺延（起始 ${String(updated.start_version || updated.baseline || "")}）`
      : "已关闭版本号自动顺延";
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data: updated,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["version-numbering", "releases"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-versions",
        label: "前往版本设置",
      },
      error_message: "",
    };
  }

  if (operation === "configure_notification_channel") {
    const action = params.action === "delete" ? "delete" : "upsert";
    const purpose = String(params.purpose || "team").trim();
    if (action === "delete") {
      await backendJsonOrThrow<Record<string, unknown>>(
        ctx.apiOrigin,
        `/api/notifications/${encodeURIComponent(purpose)}`,
        { method: "DELETE" },
        "删除群通知渠道失败",
      );
    } else {
      const existingRes = await backendJson<
        Array<{ platform: string; purpose: string; webhook: string }>
      >(ctx.apiOrigin, "/api/notifications");
      const existing = existingRes.ok && Array.isArray(existingRes.body) ? existingRes.body : [];
      const others = existing
        .filter((item) => item.purpose !== purpose)
        .map((item) => ({
          platform: item.platform,
          purpose: item.purpose,
          webhook: item.webhook,
          secret: "",
        }));
      others.push({
        platform: params.platform === "feishu" ? "feishu" : "wecom",
        purpose,
        webhook: String(params.webhook || "").trim(),
        secret: String(params.secret || ""),
      });
      await backendJsonOrThrow<Record<string, unknown>>(
        ctx.apiOrigin,
        "/api/notifications",
        { method: "PUT", body: JSON.stringify({ channels: others }) },
        "保存群通知渠道失败",
      );
    }
    const msg =
      action === "delete" ? `已清空 ${purpose} 群通知渠道` : `已保存 ${purpose} 群通知渠道`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        purpose,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["notifications"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-notifications",
        label: "前往通知设置",
      },
      error_message: "",
    };
  }

  if (operation === "update_pipeline_watch_config") {
    const updated = await injectLocalJsonOrThrow<Record<string, unknown>>(
      ctx.app,
      "PATCH",
      "/local/pipeline-watch/config",
      params,
      "保存流水线追踪配置失败",
    );
    const msg = "流水线与 ArgoCD 联动配置已保存";
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data: updated,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["pipeline-watch-config"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-team",
        label: "查看流水线配置",
      },
      error_message: "",
    };
  }

  if (operation === "update_upgrade_settings") {
    const updated = ctx.updateManager
      ? ctx.updateManager.updateSettings({
          ...(typeof params.autoCheck === "boolean" ? { autoCheck: params.autoCheck } : {}),
          ...(typeof params.checkIntervalMinutes === "number"
            ? { checkIntervalMinutes: params.checkIntervalMinutes }
            : {}),
          ...(typeof params.ignoredVersion === "string"
            ? { ignoredVersion: params.ignoredVersion }
            : {}),
        })
      : await injectLocalJsonOrThrow<Record<string, unknown>>(
          ctx.app,
          "PATCH",
          "/local/update/settings",
          params,
          "更新系统检查策略失败",
        );
    const msg = "系统更新检查策略已更新";
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        settings: updated,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["system-update-status"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/settings#settings-update",
        label: "前往系统更新设置",
      },
      error_message: "",
    };
  }

  if (operation === "restore_archived") {
    const entityType = String(params.entity_type || "");
    const id = String(params.id || "").trim();
    if (!id) throw new Error("缺少待恢复实体 ID");
    const routeMap: Record<string, string> = {
      requirement: `/api/requirements/${encodeURIComponent(id)}/restore`,
      workspace: `/api/workspaces/${encodeURIComponent(id)}/restore`,
      release: `/api/releases/${encodeURIComponent(id)}/restore`,
    };
    const route = routeMap[entityType];
    if (!route) throw new Error(`不支持的归档恢复类型：${entityType}`);
    const restored = await backendJsonOrThrow<Record<string, unknown>>(
      ctx.apiOrigin,
      route,
      { method: "POST", body: "{}" },
      "恢复归档实体失败",
    );
    const hrefMap: Record<string, string> = {
      requirement: `/requirements/${id}`,
      workspace: `/workspaces/${id}`,
      release: "/versions",
    };
    const msg = `已恢复归档实体：${String(params.display || id)}`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data: restored,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: [
              "requirements",
              "workspaces",
              "releases",
              "archive-requirements",
              "archive-workspaces",
            ],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: hrefMap[entityType] || "/versions/archives",
        label: "查看已恢复内容",
      },
      error_message: "",
    };
  }

  if (operation === "workspace_local_ops") {
    const action = String(params.action || "");
    if (action === "recognize") {
      const directory = String(params.directory || "").trim();
      const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
        ctx.app,
        "POST",
        "/local/discovered-workspaces/recognize",
        { directory },
        "登记本机目录失败",
      );
      const msg = `已登记本机工作台目录：${directory}`;
      return {
        status: "succeeded",
        payload: cleanPayload,
        result: {
          operation,
          summary: msg,
          data,
          client_effects: [
            {
              type: "invalidate_queries",
              queryKeys: ["workspaces", "local-mounts", "discovered-workspaces"],
              message: msg,
            },
          ] satisfies ClientUiEffect[],
          href: typeof data.id === "string" ? `/workspaces/${data.id}` : "/workspaces",
          label: "查看工作台",
        },
        error_message: "",
      };
    }

    const wsId = String(params.workspace_id || "").trim();
    if (!wsId) throw new Error("缺少目标 Workspace ID");
    if (action === "materialize") {
      const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
        ctx.app,
        "POST",
        `/local/workspaces/${encodeURIComponent(wsId)}/materialize`,
        {},
        "挂载 Workspace 到本机失败",
      );
      const msg = `已将 Workspace ${String(params.workspace_slug || wsId)} 挂载到本机`;
      return {
        status: "succeeded",
        payload: cleanPayload,
        result: {
          operation,
          summary: msg,
          data,
          client_effects: [
            {
              type: "invalidate_queries",
              queryKeys: ["workspaces", "local-mounts", "workspace-folders"],
              message: msg,
            },
          ] satisfies ClientUiEffect[],
          href: `/workspaces/${wsId}`,
          label: "查看 Workspace",
        },
        error_message: "",
      };
    }
    if (action === "apply") {
      const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
        ctx.app,
        "POST",
        `/local/workspaces/${encodeURIComponent(wsId)}/apply`,
        {},
        "同步本机 Workspace 副本失败",
      );
      const msg = `已同步本机 Workspace 副本：${String(params.workspace_slug || wsId)}`;
      return {
        status: "succeeded",
        payload: cleanPayload,
        result: {
          operation,
          summary: msg,
          data,
          client_effects: [
            {
              type: "invalidate_queries",
              queryKeys: ["workspaces", "local-mounts", "workspace-folders"],
              message: msg,
            },
          ] satisfies ClientUiEffect[],
          href: `/workspaces/${wsId}`,
          label: "查看 Workspace",
        },
        error_message: "",
      };
    }
    if (action === "merge") {
      const repoId = String(params.repository_id || "").trim();
      const target = params.target === "staging" ? "staging" : "test";
      if (!repoId) throw new Error("合入分支缺少 repository_id");
      const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
        ctx.app,
        "POST",
        `/local/workspaces/${encodeURIComponent(wsId)}/repositories/${encodeURIComponent(repoId)}/merge`,
        {
          target,
          ...(typeof params.branch === "string" && params.branch ? { branch: params.branch } : {}),
          ...(params.auto_watch !== undefined ? { autoWatch: Boolean(params.auto_watch) } : {}),
        },
        `合入 ${target} 分支失败`,
      );
      const msg = `已将 ${String(params.repository_alias || repoId)} 合入 ${target} 分支`;
      return {
        status: "succeeded",
        payload: cleanPayload,
        result: {
          operation,
          summary: msg,
          data,
          client_effects: [
            {
              type: "invalidate_queries",
              queryKeys: ["workspaces", "deploy-watches"],
              message: msg,
            },
          ] satisfies ClientUiEffect[],
          href: `/workspaces/${wsId}`,
          label: "查看 Workspace",
        },
        error_message: "",
      };
    }
    throw new Error(`不支持的 workspace_local_ops 动作：${action}`);
  }

  if (operation === "clone_repository") {
    const repoId = String(params.repository_id || "").trim();
    if (!repoId) throw new Error("缺少仓库 ID");
    const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
      ctx.app,
      "POST",
      `/local/repositories/${encodeURIComponent(repoId)}/clone`,
      {},
      "克隆仓库到本机失败",
    );
    const msg = `已克隆仓库 ${String(params.repository_alias || repoId)} 到本机`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["repositories", "local-settings"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/repositories",
        label: "前往仓库管理",
      },
      error_message: "",
    };
  }

  if (operation === "create_release") {
    const created = await backendJsonOrThrow<{ id: string; name: string; message?: string }>(
      ctx.apiOrigin,
      "/api/releases",
      {
        method: "POST",
        body: JSON.stringify({
          ...(typeof params.name === "string" && params.name.trim()
            ? { name: params.name.trim() }
            : {}),
          ...(typeof params.release_date === "string" && params.release_date.trim()
            ? { release_date: params.release_date.trim() }
            : {}),
          notes_md: typeof params.notes_md === "string" ? params.notes_md : "",
          ...(Array.isArray(params.requirement_ids)
            ? { requirement_ids: params.requirement_ids }
            : {}),
        }),
      },
      "新建发布版本失败",
    );
    const msg = `已新建发布版本：${created.name}`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        id: created.id,
        name: created.name,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["releases", "requirements"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: "/versions",
        label: "前往版本管理",
      },
      error_message: "",
    };
  }

  if (operation === "manage_requirement_acceptance") {
    const reqId = String(params.requirement_id || "").trim();
    const action = params.action === "replace" ? "replace" : "add";
    const items = Array.isArray(params.items)
      ? params.items.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    if (!reqId || items.length === 0) throw new Error("缺少需求 ID 或验收项内容");
    if (action === "replace") {
      await backendJsonOrThrow<Record<string, unknown>>(
        ctx.apiOrigin,
        `/api/requirements/${encodeURIComponent(reqId)}`,
        { method: "PATCH", body: JSON.stringify({ acceptance_items: items }) },
        "更新需求验收项失败",
      );
    } else {
      for (const content of items) {
        await backendJsonOrThrow<Record<string, unknown>>(
          ctx.apiOrigin,
          `/api/requirements/${encodeURIComponent(reqId)}/acceptance-items`,
          { method: "POST", body: JSON.stringify({ content }) },
          "新增需求验收项失败",
        );
      }
    }
    const msg = `已${action === "replace" ? "更新" : "新增"}需求 ${String(params.requirement_key || reqId)} 的 ${items.length} 条验收项`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["requirements"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: `/requirements/${reqId}`,
        label: "查看需求详情",
      },
      error_message: "",
    };
  }

  if (operation === "trigger_predev_analysis") {
    const reqId = String(params.requirement_id || "").trim();
    if (!reqId) throw new Error("缺少需求 ID");
    const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
      ctx.app,
      "POST",
      `/local/requirements/${encodeURIComponent(reqId)}/predev-analysis`,
      {
        ...(Array.isArray(params.repositories) ? { repositories: params.repositories } : {}),
        ...(typeof params.extra_question === "string" && params.extra_question
          ? { extraQuestion: params.extra_question }
          : {}),
      },
      "启动需求前置影响面分析失败",
    );
    const msg = `已启动需求 ${String(params.requirement_key || reqId)} 前置影响面分析任务`;
    return {
      status: "succeeded",
      payload: cleanPayload,
      result: {
        operation,
        summary: msg,
        data,
        client_effects: [
          {
            type: "invalidate_queries",
            queryKeys: ["requirements"],
            message: msg,
          },
        ] satisfies ClientUiEffect[],
        href: `/requirements/${reqId}`,
        label: "查看需求分析进度",
      },
      error_message: "",
    };
  }

  throw new Error(`未实现的系统控制操作：${operation}`);
}

export function createSystemControlTools(options: SystemControlToolsOptions): ChatAgentTool[] {
  const home = options.home || stateDirectory();

  return [
    {
      name: "get_system_state",
      label: "读取系统与本机状态",
      category: "System",
      description:
        "只读查询本机客户端和系统全局状态，包括团队协作开关与成员身份、本机工作目录/Git/AI 模型配置、Skills 启停目录、内置 Agent Tools 目录、MCP Servers、群机器人通知渠道、版本号顺延规则、CI/CD 流水线配置、归档中心内容、系统更新状态、未登记本机目录和长期记忆。",
      parameters: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: [
              "overview",
              "team",
              "settings",
              "skills",
              "tools",
              "mcp",
              "notifications",
              "version_numbering",
              "pipeline_watch",
              "archives",
              "update",
              "discovered_workspaces",
              "memories",
            ],
            description: "要查询的系统分区，默认 overview",
          },
        },
      },
      execute: async (args) => {
        const section =
          typeof args.section === "string" && args.section.trim()
            ? args.section.trim()
            : "overview";
        return await readSystemStateSection(options, section);
      },
    },
    {
      name: "execute_system_quick_action",
      label: "执行即时系统操作",
      category: "System",
      description:
        "立即生效并实时刷新前端界面的非破坏性系统控制操作：切换浅/深/跟随系统外观主题（set_theme）、跳转站内页面（navigate）、开启或关闭团队协作模式（set_team_mode）、启停 Skill（toggle_skill）、启停或重置内置 Agent Tool（toggle_agent_tool）、检查系统更新（check_system_update）、测试团队/MCP/AI/群机器人连通性（test_connection）。当用户要求「关闭团队协作」「开启团队协作」「切深色主题」「打开设置页」「关闭/开启某个 Skill 或工具」时必须直接调用此工具使其立刻生效并刷新页面，严禁只口头提示或宣称无法操作。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "set_theme",
              "navigate",
              "set_team_mode",
              "toggle_skill",
              "toggle_agent_tool",
              "check_system_update",
              "test_connection",
            ],
            description: "要立即执行的系统快捷控制动作",
          },
          theme: {
            type: "string",
            enum: ["light", "dark", "system"],
            description: "set_theme 时的目标主题",
          },
          to: {
            type: "string",
            description:
              "navigate 时的目标页面路径或别名（如 /settings、/workspaces、/requirements、/versions、/repositories、/inbox）",
          },
          enabled: {
            type: "boolean",
            description: "set_team_mode / toggle_skill / toggle_agent_tool 时的目标开关状态",
          },
          skill_id: {
            type: "string",
            description: "toggle_skill 时的 Skill ID（如 think、code-search）",
          },
          tool_name: {
            type: "string",
            description: "toggle_agent_tool 时的内置工具名",
          },
          reset_all: {
            type: "boolean",
            description: "toggle_agent_tool 时是否一键恢复全部工具启用",
          },
          target: {
            type: "string",
            enum: ["team", "mcp", "ai", "notification"],
            description: "test_connection 时的探测目标",
          },
          id: {
            type: "string",
            description: "test_connection target=mcp 时的 MCP Server ID",
          },
          purpose: {
            type: "string",
            enum: ["plan", "review", "team"],
            description: "test_connection target=notification 时的群通知用途",
          },
        },
        required: ["action"],
      },
      execute: async (args) => {
        const action = String(args.action || "").trim();

        if (action === "set_theme") {
          const theme = args.theme === "dark" || args.theme === "system" ? args.theme : "light";
          const label = theme === "dark" ? "深色" : theme === "system" ? "跟随系统" : "浅色";
          const message = `已切换外观主题为「${label}」`;
          return {
            summary: message,
            data: { action, theme, applied: true },
            uiEffects: [{ type: "set_theme", theme, message }],
          };
        }

        if (action === "navigate") {
          const to = normalizeNavigateTarget(String(args.to || "/chat"));
          const message = `已跳转至 ${to}`;
          return {
            summary: message,
            data: { action, to, applied: true },
            uiEffects: [{ type: "navigate", to, message }],
          };
        }

        if (action === "set_team_mode") {
          const enabled = Boolean(args.enabled);
          const { saved, message, uiEffect } = await applyTeamModeToggle(
            home,
            options.apiOrigin,
            enabled,
            options.pipelineWatcher,
          );
          const undoEnabled = !saved.enabled;
          const undoProposal: ChatActionProposal = {
            intent: "system_control",
            title: saved.enabled ? "团队协作模式已开启" : "团队协作模式已关闭",
            payload: {
              operation: "set_team_mode",
              params: { enabled: undoEnabled },
            },
            preview: {
              operation: "set_team_mode",
              operation_label: "团队协作模式",
              category: "团队与共享",
              quick_receipt: true,
              applied: true,
              applied_summary: message,
              undo_label: undoEnabled ? "撤销 · 重新开启团队协作" : "撤销 · 重新关闭团队协作",
              href: "/settings#settings-team",
            },
          };
          return {
            summary: message,
            data: {
              action,
              applied: true,
              enabled: saved.enabled,
              member: saved.member,
              display_name: saved.displayName,
              effective_api_origin: saved.effectiveApiOrigin,
              origin_changed: saved.originChanged,
            },
            proposal: undoProposal,
            uiEffects: [uiEffect],
          };
        }

        if (action === "toggle_skill") {
          const skillId = String(args.skill_id || "").trim();
          const enabled = args.enabled !== false;
          const toggled = toggleSkillInState(home, skillId, enabled);
          const message = `已${enabled ? "启用" : "停用"} Skill /${toggled.id}（${toggled.name}）`;
          const undoProposal: ChatActionProposal = {
            intent: "system_control",
            title: message,
            payload: {
              operation: "toggle_skill",
              params: { skill_id: toggled.id, enabled: !toggled.enabled },
            },
            preview: {
              operation: "toggle_skill",
              operation_label: `Skill /${toggled.id}`,
              category: "Skills 管理",
              quick_receipt: true,
              applied: true,
              applied_summary: message,
              undo_label: toggled.enabled
                ? `撤销 · 停用 /${toggled.id}`
                : `撤销 · 重新启用 /${toggled.id}`,
              href: "/settings#settings-skills",
            },
          };
          return {
            summary: message,
            data: { action, applied: true, ...toggled },
            proposal: undoProposal,
            uiEffects: [
              {
                type: "invalidate_queries",
                queryKeys: ["agent-skills", "skill-catalog", "agent-context-meta"],
                message,
              },
            ],
          };
        }

        if (action === "toggle_agent_tool") {
          const toggled = toggleAgentToolInState(home, {
            toolName: typeof args.tool_name === "string" ? args.tool_name : undefined,
            enabled: args.enabled !== undefined ? Boolean(args.enabled) : undefined,
            resetAll: Boolean(args.reset_all),
          });
          const message = toggled.resetAll
            ? "已恢复启用全部内置 Agent 工具"
            : `已${toggled.enabled ? "启用" : "停用"}内置工具 ${toggled.toolName}`;
          const undoProposal: ChatActionProposal | undefined = toggled.resetAll
            ? undefined
            : {
                intent: "system_control",
                title: message,
                payload: {
                  operation: "toggle_agent_tool",
                  params: { tool_name: toggled.toolName, enabled: !toggled.enabled },
                },
                preview: {
                  operation: "toggle_agent_tool",
                  operation_label: `工具 ${toggled.toolName}`,
                  category: "Agent 工具",
                  quick_receipt: true,
                  applied: true,
                  applied_summary: message,
                  undo_label: toggled.enabled
                    ? `撤销 · 停用 ${toggled.toolName}`
                    : `撤销 · 重新启用 ${toggled.toolName}`,
                  href: "/settings#settings-tools",
                },
              };
          return {
            summary: message,
            data: { action, applied: true, ...toggled },
            ...(undoProposal ? { proposal: undoProposal } : {}),
            uiEffects: [
              {
                type: "invalidate_queries",
                queryKeys: ["agent-tools-catalog", "agent-context-meta"],
                message,
              },
            ],
          };
        }

        if (action === "check_system_update") {
          const status = options.updateManager
            ? await options.updateManager.checkNow()
            : await injectLocalJsonOrThrow<Record<string, unknown>>(
                options.app,
                "POST",
                "/local/update/check",
                {},
                "检查系统更新失败",
              );
          const message = "已完成系统最新版本检查";
          return {
            summary: message,
            data: { action, status },
            uiEffects: [
              {
                type: "invalidate_queries",
                queryKeys: ["system-update-status"],
              },
            ],
          };
        }

        if (action === "test_connection") {
          const target = String(args.target || "team").trim();
          if (target === "team") {
            const probe = await probeLocalTeamConnection(home, options.apiOrigin);
            return {
              summary: probe.ok
                ? `团队服务端连通正常（${probe.apiOrigin} · ${probe.latencyMs}ms · /mcp ${probe.mcp.toolCount} 工具）`
                : `团队服务端探测异常（${probe.apiOrigin}）`,
              data: { target, probe },
            };
          }
          if (target === "mcp") {
            const id = String(args.id || "").trim();
            if (!id) throw new Error("测试 MCP 连通性请提供 MCP Server id");
            const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
              options.app,
              "POST",
              `/local/mcp/servers/${encodeURIComponent(id)}/test`,
              {},
              `测试 MCP Server ${id} 失败`,
            );
            return {
              summary: data.ok ? `MCP Server ${id} 连通正常` : `MCP Server ${id} 连接异常`,
              data: { target, id, result: data },
              uiEffects: [{ type: "invalidate_queries", queryKeys: ["mcp-servers"] }],
            };
          }
          if (target === "ai") {
            const data = await injectLocalJsonOrThrow<Record<string, unknown>>(
              options.app,
              "POST",
              "/local/ai/test",
              {},
              "测试本机 AI 模型连通性失败",
            );
            return {
              summary: "本机 AI 模型连通性测试完成",
              data: { target, result: data },
            };
          }
          if (target === "notification") {
            const purpose = String(args.purpose || "team").trim();
            const data = await backendJsonOrThrow<Record<string, unknown>>(
              options.apiOrigin,
              `/api/notifications/${encodeURIComponent(purpose)}/test`,
              { method: "POST", body: "{}" },
              `测试 ${purpose} 群机器人失败`,
            );
            return {
              summary: `群机器人（${purpose}）连通性测试完成`,
              data: { target, purpose, result: data },
            };
          }
          throw new Error(`不支持的连通性探测目标：${target}`);
        }

        throw new Error(`不支持的即时系统操作：${action}`);
      },
    },
    {
      name: "propose_system_control",
      label: "编排系统控制确认卡片",
      category: "System",
      actionMeta: {
        intent: "system_control",
        risk: "normal",
        defaultOutputKey: "id",
        outputFields: ["operation", "id", "summary"],
      },
      description:
        "为写库、改磁盘、删除或对外发送的系统管理与生命周期操作生成统一确认卡片（确认后自动真实落盘并实时刷新页面）。支持：claim_unowned_resources（认领无主数据）、handoff_action（签收/打回/完成/立即交付/取消交付单）、deploy_watch_action（立即探测/停止部署追踪）、update_local_settings（工作目录/Git/本地工具/AI 路由）、manage_mcp_server（启停/删除 MCP）、delete_long_term_memory（删除长期记忆）、configure_version_numbering（版本号顺延配置）、configure_notification_channel（配置/清空群通知机器人）、update_pipeline_watch_config（CI/CD 与 ArgoCD 绑定）、update_upgrade_settings（自动检查更新策略）、restore_archived（恢复归档需求/Workspace/版本）、workspace_local_ops（materialize 挂载本机 / apply 同步副本 / recognize 登记目录 / merge 合入 test 或 staging）、clone_repository（克隆仓库）、create_release（新建版本）、manage_requirement_acceptance（新增/更新需求验收项）、trigger_predev_analysis（启动前置影响面分析）。",
      parameters: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: Object.keys(SYSTEM_CONTROL_OPERATIONS),
            description: "系统控制操作标识",
          },
          params: {
            type: "object",
            description: "该操作对应的结构化参数对象",
          },
          summary: {
            type: "string",
            description: "可选，向用户展示的一句话变更摘要",
          },
        },
        required: ["operation"],
      },
      execute: async (args) => {
        const operation = String(args.operation || "").trim() as SystemControlOperation;
        if (!SYSTEM_CONTROL_OPERATIONS[operation]) {
          throw new Error(`不支持的系统控制操作：${operation}`);
        }
        const params = asRecord(args.params);
        const summary = typeof args.summary === "string" ? args.summary : undefined;
        const proposal = await buildSystemControlProposal(options, operation, params, summary);
        return {
          summary: `已生成「${proposal.title}」确认卡片，待用户确认后落地生效`,
          data: { proposal },
          proposal,
        };
      },
    },
  ];
}
