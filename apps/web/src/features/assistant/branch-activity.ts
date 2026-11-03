import { assistantAuthenticated } from "./controller.ts";

type Probe = { repositoryId: string; branch: string; compareBranch: string };

/**
 * Which branches actually carry work. A version lists every repository its requirements touch,
 * but a branch still sitting on its comparison branch is context rather than something to ship.
 * The assistant answers from the local clones; any failure returns undefined so callers keep the
 * payload untouched — an unreachable assistant must not shrink a release.
 */
export async function changedBranchKeys(probes: Probe[]) {
  if (!probes.length) return undefined;
  try {
    const answer = await assistantAuthenticated<{ active: string[] }>("/versions/branch-activity", {
      method: "POST",
      body: JSON.stringify({ branches: probes }),
    });
    return new Set(answer.active);
  } catch {
    return undefined;
  }
}

export const branchKey = (repositoryId: string, branch: string) => repositoryId + "\u0000" + branch;

/**
 * Drops unchanged branches from a repository list, and with them any repository left empty.
 * Shared so the version page and the push plan agree on which repositories belong to a release.
 */
export async function pruneUnchangedBranches<
  T extends { repositoryId?: string; branches: string[]; commitCompareBranch?: string },
>(repositories: T[]): Promise<T[]> {
  if (!Array.isArray(repositories) || !repositories.length) return repositories;
  const probes = repositories.flatMap((repo) =>
    (repo.branches || []).map((branch) => ({
      repositoryId: repo.repositoryId || "",
      branch,
      compareBranch: repo.commitCompareBranch || "",
    })),
  );
  const keep = await changedBranchKeys(probes);
  if (!keep) return repositories;
  return repositories
    .map((repo) => ({
      ...repo,
      branches: repo.branches.filter((branch) =>
        keep.has(branchKey(repo.repositoryId || "", branch)),
      ),
    }))
    .filter((repo) => repo.branches.length);
}
