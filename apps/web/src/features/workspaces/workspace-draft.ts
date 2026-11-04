import { type Requirement } from "../../shared/types.ts";
export function workspaceSlugFrom(requirement: Requirement) {
  const base =
    "requirement-" +
    (requirement.key
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .replace(/\.{2,}/g, "-")
      .replace(/^requirements?-/, "")
      .slice(0, 64) || "workspace");
  const used = new Set((requirement.workspaces || []).map((item) => item.slug));
  if (!used.has(base)) return base;
  let index = 2;
  while (used.has(base + "-" + index) && index < 100) index += 1;
  return base + "-" + index;
}

/** 从需求创建 Workspace 时的默认名称与描述；工作台单独创建时不给默认值。 */
export function workspaceDefaultsFrom(requirement: Requirement) {
  return { slug: workspaceSlugFrom(requirement), description: requirement.title };
}

export function draftsFromRequirement(requirement?: Requirement | null) {
  return (requirement?.repositories || []).map((repo) => ({
    repositoryId: repo.repositoryId,
    branch: repo.branch || "",
    mode: repo.mode || "worktree",
    fromRef: repo.fromRef || "",
  }));
}
