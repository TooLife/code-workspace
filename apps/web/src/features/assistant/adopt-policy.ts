import type { WorkspaceMount } from "@code-workspace/contracts";

export interface AdoptItem {
  workspaceId: string;
  slug: string;
  definitionRevision: number;
  aliases: string[];
}

type WorkspaceLike = {
  id?: unknown;
  slug?: unknown;
  definitionRevision?: unknown;
  repositories?: unknown;
};

function aliasesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((repo) => (repo && typeof repo === "object" ? (repo as { alias?: unknown }).alias : ""))
    .filter((alias): alias is string => typeof alias === "string" && alias !== "");
}

/**
 * Workspaces the shared definition knows about but this device has no usable copy of.
 * Records come from any GET /workspaces|/requirements payload shape, so nested arrays are walked.
 */
export function missingMounts(
  records: unknown,
  mounts: Array<WorkspaceMount & { exists?: boolean }>,
): AdoptItem[] {
  const known = new Set(
    mounts
      .filter((mount) => mount.workspaceId && mount.exists !== false)
      .map((mount) => mount.workspaceId),
  );
  const seen = new Set<string>();
  const items: AdoptItem[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as WorkspaceLike;
    if (typeof record.id === "string" && typeof record.slug === "string") {
      const revision = Number(record.definitionRevision);
      if (
        !known.has(record.id) &&
        !seen.has(record.id) &&
        Number.isSafeInteger(revision) &&
        revision >= 1
      ) {
        seen.add(record.id);
        items.push({
          workspaceId: record.id,
          slug: record.slug,
          definitionRevision: revision,
          aliases: aliasesOf(record.repositories),
        });
      }
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (key === "repositories") continue;
      if (nested && typeof nested === "object") visit(nested);
    }
  };
  visit(records);
  return items;
}

export function adoptCacheKey(deviceId: string, root: string, items: AdoptItem[]): string {
  const parts = items
    .map((item) => `${item.workspaceId}@${item.definitionRevision}`)
    .sort()
    .join(",");
  return `${deviceId}|${root}|${parts}`;
}
