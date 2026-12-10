export type StagingCoverage = {
  repository: string;
  branches: Array<{ name: string; included: boolean; differentSha?: boolean }>;
  extras: Array<{ sha: string; subject: string; note?: string }>;
};

type CoverageCommit = { sha?: string; shortSha?: string; subject?: string };
type CoverageBranch = {
  name?: string;
  unresolved?: string;
  expectedCommits?: string[];
  missingCommits?: string[];
  equivalentCommits?: unknown[];
};
type CoverageEntry = { sha?: string; reason?: string; commitDetails?: CoverageCommit[] };
type CoverageSnapshot = {
  results?: Array<{
    alias?: string;
    repositoryId?: string;
    branches?: CoverageBranch[];
    nonVersionEntries?: CoverageEntry[];
  }>;
};

function shortCommit(sha: string, short?: string) {
  const value = (short || sha).toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(value) ? value.slice(0, 7) : "";
}

function extraCommits(entries: CoverageEntry[]) {
  const seen = new Set<string>();
  const extras: StagingCoverage["extras"] = [];
  for (const entry of entries) {
    const details = entry.commitDetails?.length
      ? entry.commitDetails
      : [{ sha: entry.sha, shortSha: String(entry.sha || "").slice(0, 7), subject: "" }];
    for (const commit of details) {
      const full = String(commit.sha || entry.sha || "");
      const sha = shortCommit(full, commit.shortSha);
      const key = full || sha;
      if (!sha || seen.has(key)) continue;
      seen.add(key);
      const note =
        entry.reason && entry.reason.includes("补丁相同、说明不同") ? "补丁相同、说明不同" : "";
      extras.push({
        sha,
        subject: String(commit.subject || "")
          .replace(/[\r\n]+/g, " ")
          .trim()
          .slice(0, 200),
        ...(note ? { note } : {}),
      });
    }
  }
  return extras;
}

/** 个人分支相对 production 的提交是否都在 staging，以及 staging 上不属于这些分支的提交。 */
export function stagingCoverage(snapshot: CoverageSnapshot): StagingCoverage[] {
  return (snapshot.results || []).map((repo) => ({
    repository: String(repo.alias || repo.repositoryId || ""),
    branches: (repo.branches || []).map((branch) => {
      const included =
        !branch.unresolved &&
        Array.isArray(branch.expectedCommits) &&
        !(branch.missingCommits || []).length;
      return {
        name: String(branch.name || ""),
        included,
        ...(included && (branch.equivalentCommits || []).length ? { differentSha: true } : {}),
      };
    }),
    extras: extraCommits(repo.nonVersionEntries || []),
  }));
}

export function stagingCoverageText(rows: StagingCoverage[]) {
  return rows
    .map((repo) => {
      const lines = [repo.repository + ":"];
      for (const branch of repo.branches) {
        const label = branch.differentSha
          ? "已包含（提交号不同）"
          : branch.included
            ? "已包含"
            : "未包含";
        lines.push("- " + branch.name + "（staging " + label + "）");
      }
      if (repo.extras.length) {
        lines.push("- 多出部分");
        for (const extra of repo.extras) {
          const note = extra.note ? "（" + extra.note + "）" : "";
          lines.push("    - " + extra.sha + "：" + extra.subject + note);
        }
      }
      return lines.join("\n");
    })
    .join("\n\n");
}
