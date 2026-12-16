/**
 * 默认停用的内置 Skill 列表。
 * 保留其源码、执行器与「设置 → Skills 管理」条目；仅当用户显式开启（写入 `state.enabledSkills`）时生效。
 */
export const DEFAULT_DISABLED_SKILLS = ["impact-analysis", "requirement-draft", "think"] as const;

const DEFAULT_DISABLED_SKILL_SET = new Set<string>(DEFAULT_DISABLED_SKILLS);

export function isDefaultDisabledSkill(id: string): boolean {
  return DEFAULT_DISABLED_SKILL_SET.has(id);
}
