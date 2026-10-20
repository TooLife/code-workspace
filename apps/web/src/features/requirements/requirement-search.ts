import { type Requirement } from "../../shared/types.ts";
export function requirementMatches(item: Requirement, keyword: string) {
  if (!keyword) return true;
  const versions = (item.versions || []).flatMap((version) => [
    version.name,
    version.releaseDate || "",
  ]);
  return [item.key, item.title, item.workspaceSlug || "", ...versions]
    .join("\n")
    .toLowerCase()
    .includes(keyword);
}
