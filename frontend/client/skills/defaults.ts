/**
 * 默认停用的内置 Skill 列表。
 * 保留其源码、执行器与「设置 → Skills 管理」条目；仅当用户显式开启（写入 `state.enabledSkills`）时生效。
 */
export const DEFAULT_DISABLED_SKILLS = [
  "code-search",
  "impact-analysis",
  "requirement-draft",
  "think",
] as const;

const DEFAULT_DISABLED_SKILL_SET = new Set<string>(DEFAULT_DISABLED_SKILLS);

export function isDefaultDisabledSkill(id: string): boolean {
  return DEFAULT_DISABLED_SKILL_SET.has(id);
}

/**
 * 在用户显式选择外部 Worker（Claude / Codex / Grok / Antigravity）时，
 * 为防止主模型抢占读仓调研与代码分析任务而从隐式 `run_skill` 路由中暂时隐藏的重型内置分析 Skill。
 */
export const WORKER_CONFLICTING_ANALYSIS_SKILLS = [
  "code-search",
  "think",
  "impact-analysis",
  "repo-summary",
] as const;

const WORKER_CONFLICTING_SKILL_SET = new Set<string>(WORKER_CONFLICTING_ANALYSIS_SKILLS);

export function isWorkerConflictingAnalysisSkill(id: string): boolean {
  return WORKER_CONFLICTING_SKILL_SET.has(id);
}

/**
 * 仅在「团队协作模式」开启时暴露的内置 Skill 列表。
 * 关闭团队协作模式时对 `/` 菜单、Skills 管理目录、Prompt 路由与直调入口完全隐藏，100% 对齐单机版。
 */
export const TEAM_ONLY_SKILLS = ["config-user", "team-sync", "handoff", "watch-deploy"] as const;

const TEAM_ONLY_SKILL_SET = new Set<string>(TEAM_ONLY_SKILLS);

export function isTeamOnlySkill(id: string): boolean {
  return TEAM_ONLY_SKILL_SET.has(id);
}

/**
 * 仅在「团队协作模式」开启时注册给主 Agent 的工具列表，关闭时自动省略以节省上下文 Token。
 */
export const TEAM_ONLY_CHAT_TOOLS = [
  "list_team_members",
  "list_agent_handoffs",
  "list_deploy_watches",
  "propose_create_handoff",
  "propose_send_team_reminder",
  "propose_start_deploy_watch",
] as const;

const TEAM_ONLY_CHAT_TOOL_SET = new Set<string>(TEAM_ONLY_CHAT_TOOLS);

export function isTeamOnlyChatTool(name: string): boolean {
  return TEAM_ONLY_CHAT_TOOL_SET.has(name);
}
