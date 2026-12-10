import {
  loadCommitDetails,
  parseNameStatus,
  takeCommitDetails,
  type CommitDetail,
} from "./commit-details.ts";
import { applyPatchEquivalence, type EquivalentCommit } from "./patch-equivalence.ts";

type Git = (cwd: string, args: string[]) => Promise<string>;
type Ref = { name: string; sha: string };
type Branch = {
  name: string;
  sha: string;
  requirementIds: string[];
  expectedCommits?: string[];
  missingCommits?: string[];
  coveredCommits?: string[];
  status?: string;
  /** Set when the branch could not be resolved on the remote; the rest of the repository still runs. */
  unresolved?: string;
  commitDetails?: CommitDetail[];
  detailsTruncated?: boolean;
  /** 补丁与提交说明都一致、但提交号不同的个人分支提交。 */
  equivalentCommits?: EquivalentCommit[];
};
export type OutsideEntry = {
  kind: "branch" | "commit";
  name?: string;
  sha: string;
  reason: string;
  commits?: string[];
  commitDetails?: CommitDetail[];
  detailsTruncated?: boolean;
};
const lines = (text: string) => (text ? text.split("\n") : []);
export const cleanBranch = (name: string) =>
  name
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
export async function frozenRefs(git: Git, cwd: string): Promise<Ref[]> {
  return lines(
    await git(cwd, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)%09%(symref)",
      "refs/remotes/origin/",
    ]),
  )
    .map((line) => line.split("\t"))
    .filter((parts) => !parts[2] && !parts[0].endsWith("/HEAD"))
    .map(([name, sha]) => ({ name: cleanBranch(name), sha }));
}

export function scopeStatus(
  conflict: boolean,
  branches: Branch[],
  nonVersionEntries: OutsideEntry[],
) {
  if (conflict) return "CONFLICT";
  return branches.some((branch) => branch.unresolved || (branch.missingCommits || []).length) ||
    nonVersionEntries.length
    ? "WARN"
    : "PASS";
}

// Ancestry is the first pass. A missing branch commit can still match one unattributed
// staging commit when that patch-id is unique and the subject plus body are the same.
export async function branchScope(
  git: Git,
  cwd: string,
  productionSha: string,
  stagingSha: string,
  refs: Ref[],
  branches: Branch[],
  production: string,
  staging: string,
) {
  const nodes = lines(
    await git(cwd, ["rev-list", "--topo-order", "--parents", productionSha + ".." + stagingSha]),
  ).map((line) => line.split(" "));
  const incoming = new Set(nodes.map(([sha]) => sha));
  const histories = new Map<string, Set<string>>();
  const history = async (sha: string) => {
    if (!histories.has(sha))
      histories.set(sha, new Set(lines(await git(cwd, ["rev-list", productionSha + ".." + sha]))));
    return histories.get(sha)!;
  };
  const accounted = new Set<string>();
  for (const branch of branches) {
    // An unresolved name has no history to compare; it keeps its own entry instead of
    // blocking the repository, and is reported as an anomaly by the caller.
    if (branch.unresolved) {
      branch.status = "UNRESOLVED";
      continue;
    }
    const expected = [...(await history(branch.sha))];
    branch.expectedCommits = expected;
    branch.coveredCommits = expected.filter((sha) => incoming.has(sha));
    branch.missingCommits = expected.filter((sha) => !incoming.has(sha));
    branch.status = !branch.missingCommits.length ? "COVERED" : "MISSING";
    branch.coveredCommits.forEach((sha) => accounted.add(sha));
  }
  const eligible = refs.filter(
    (ref) => ![cleanBranch(production), cleanBranch(staging)].includes(ref.name),
  );
  const plan = new Set(branches.map((branch) => cleanBranch(branch.name)));
  const nonVersionEntries: OutsideEntry[] = [];
  const recorded = new Set<string>();
  const candidates = new Set<string>();
  // Include staging tip merge side parents so a just-merged extra branch is attributed.
  for (const [, ...parents] of nodes)
    for (const parent of parents.slice(1)) if (incoming.has(parent)) candidates.add(parent);
  // Covers fast-forward histories where a branch tip itself is reachable without a merge node.
  for (const ref of eligible) if (incoming.has(ref.sha)) candidates.add(ref.sha);
  for (const tip of candidates) {
    const exact = eligible.filter((ref) => ref.sha === tip);
    let matches = exact;
    if (!matches.length) {
      // An advanced branch can still contain its historical merged tip. Ambiguous names are not guessed.
      const containing = new Set(
        lines(
          await git(cwd, [
            "for-each-ref",
            "--contains=" + tip,
            "--format=%(refname)",
            "refs/remotes/origin/",
          ]),
        ).map(cleanBranch),
      );
      matches = eligible.filter((ref) => containing.has(ref.name));
    }
    if (matches.length !== 1) continue;
    const ref = matches[0],
      introduced = [...(await history(tip))].filter((sha) => incoming.has(sha));
    introduced.forEach((sha) => accounted.add(sha));
    if (!plan.has(ref.name) && !recorded.has(ref.name)) {
      recorded.add(ref.name);
      nonVersionEntries.push({
        kind: "branch",
        name: ref.name,
        sha: tip,
        reason: "本次引入，未在版本清单",
        commits: introduced,
      });
    }
  }
  const fallback = new Map<string, OutsideEntry>();
  for (const [sha, ...parents] of nodes) {
    if (parents.length < 2) {
      if (accounted.has(sha)) continue;
      const changed = parseNameStatus(
        await git(cwd, [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-status",
          "-r",
          "--no-ext-diff",
          "--no-textconv",
          sha,
        ]),
      );
      if (changed.length) fallback.set(sha, { kind: "commit", sha, reason: "未识别来源分支" });
    } else if (!accounted.has(sha)) {
      // Do not repeat the side branch's normal merged files as an additional commit.
      // Preserve unassigned merge-resolution changes, including historical conflict resolution.
      let independent = parents.length !== 2;
      if (parents.length === 2) {
        try {
          const automatic = (
            await git(cwd, ["merge-tree", "--write-tree", parents[0], parents[1]])
          ).split("\n")[0];
          const actual = await git(cwd, ["rev-parse", sha + "^{tree}"]);
          independent = automatic !== actual;
        } catch (error) {
          if ((error as { code?: number }).code !== 1) throw error;
          independent = true;
        }
      }
      if (
        independent &&
        parseNameStatus(
          await git(cwd, [
            "diff",
            "--name-status",
            "--no-ext-diff",
            "--no-textconv",
            parents[0],
            sha,
          ]),
        ).length
      )
        fallback.set(sha, { kind: "commit", sha, reason: "未归属分支的合并变动" });
    }
  }
  await applyPatchEquivalence(git, cwd, branches, fallback);
  nonVersionEntries.push(...fallback.values());
  await attachCommitDetails(git, cwd, branches, nonVersionEntries);
  return {
    nonVersionEntries,
    extraCommits: [...fallback.keys()],
    incomingCommits: [...incoming],
    remoteLatestCommitId: productionSha,
    mergedStagingCommitId: stagingSha,
  };
}

async function attachCommitDetails(
  git: Git,
  cwd: string,
  branches: Branch[],
  nonVersionEntries: OutsideEntry[],
) {
  const lists = [
    ...branches.map((branch) => branch.expectedCommits || []),
    ...nonVersionEntries.map((entry) => (entry.commits?.length ? entry.commits : [entry.sha])),
  ];
  const bySha = await loadCommitDetails(git, cwd, lists.flat());
  const apply = (shas: string[]) => takeCommitDetails(bySha, shas);
  for (const branch of branches) {
    if (!branch.expectedCommits) continue;
    Object.assign(branch, apply(branch.expectedCommits));
  }
  for (const entry of nonVersionEntries) {
    const shas = entry.commits?.length ? entry.commits : [entry.sha];
    Object.assign(entry, apply(shas));
  }
}
