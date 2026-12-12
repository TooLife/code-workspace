import type { WorkspaceDefinition } from "../api/types.ts";

export function workspaceDisplayTitle(
  workspace: Pick<WorkspaceDefinition, "slug" | "description">,
  requirementTitle?: string | null,
): string {
  const description = workspace.description?.trim();
  if (description) return description;
  const reqTitle = requirementTitle?.trim();
  if (reqTitle) return reqTitle;
  return workspace.slug;
}

export function workspaceSecondarySlug(
  workspace: Pick<WorkspaceDefinition, "slug" | "description">,
  requirementTitle?: string | null,
): string | null {
  const primary = workspaceDisplayTitle(workspace, requirementTitle);
  return primary === workspace.slug ? null : workspace.slug;
}
