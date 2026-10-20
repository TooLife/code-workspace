import { type Requirement } from "./types.ts";
export const batchName = (name?: string) =>
  name?.startsWith("待定版本") ? "未编号" : name || "未编号";

export function workspaceSummary(item: Requirement) {
  const slug = item.workspaceSlug?.trim();
  if (!slug) return "";
  const repos = (item.workspaceRepositories || []).filter(Boolean);
  return repos.length ? slug + "(" + repos.join(", ") + ")" : slug;
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function nextReleaseName(name: string) {
  const match = /^V?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i.exec(name);
  if (!match) return "";
  const major = Number(match[1]),
    minor = Number(match[2]),
    patch = Number(match[3]);
  return `V${major}.${minor + (patch === 99 ? 1 : 0)}.${patch === 99 ? 0 : patch + 1}`;
}
