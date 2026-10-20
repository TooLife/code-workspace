export const WORKSPACE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function validateWorkspaceSlug(value: string): boolean {
  return WORKSPACE_SLUG.test(value) && value !== "." && value !== ".." && !value.includes("..");
}

export function assertWorkspaceSlug(value: string): void {
  if (!validateWorkspaceSlug(value)) {
    throw new Error("Workspace 标识只能包含字母、数字、点、下划线和短横线");
  }
}
