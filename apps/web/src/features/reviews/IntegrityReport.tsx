import "./integrity-report.css";
type CommitRef = { sha?: string; shortSha?: string; subject?: string };
type Branch = {
  name: string;
  expectedCommits?: string[];
  missingCommits?: string[];
  coveredCommits?: string[];
  unresolved?: string;
  equivalentCommits?: Array<{ sha: string; stagingSha: string }>;
  commitDetails?: CommitRef[];
};
type OutsideEntry = {
  kind: "branch" | "commit";
  name?: string;
  sha: string;
  reason: string;
  commitDetails?: CommitRef[];
};
export function commitWithSubject(sha: string, details?: CommitRef[]) {
  const short = sha.slice(0, 7);
  const detail = details?.find(
    (item) =>
      item.sha === sha ||
      item.shortSha === short ||
      (typeof item.sha === "string" && item.sha.startsWith(short)),
  );
  const subject = String(detail?.subject || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return subject ? short + "：" + subject : short;
}
type RepositoryResult = {
  repositoryId: string;
  alias: string;
  status: string;
  error?: string;
  branches: Branch[];
  nonVersionEntries?: OutsideEntry[];
};
export type SemanticReview = {
  findings: Array<{
    repository: string;
    branch: string;
    kind: string;
    severity: string;
    message: string;
    evidence: { shas: string[]; files?: string[] };
  }>;
  coverage?: Array<{
    repository: string;
    branches: Array<{ name: string; included: boolean }>;
    extras: Array<{ sha: string; subject: string }>;
  }>;
  summary: string;
  model: string;
  finishedAt: string;
  rounds: number;
  status: "complete" | "incomplete" | "failed";
  error?: string;
};
export type ScriptChanges = {
  status: "none" | "found" | "incomplete";
  items: Array<{ repository: string; branch?: string; path: string; reason: string }>;
};
export type ReportAnalysis = {
  results: RepositoryResult[];
  excludedRepositories: { repositoryId: string; alias: string; reason: string }[];
  requirements: { id: string; key: string; title: string }[];
  uncoveredRequirements: { id: string; key: string; title?: string }[];
  formatVersion: number;
  semanticReview?: SemanticReview;
  scriptChanges?: ScriptChanges;
};
export function reviewLabel(status: string) {
  return status === "PASS" ? "审查通过" : "审查不通过";
}
export function uncoveredRequirementText(items: Array<{ key: string; title?: string }>) {
  return items.map((item) => (item.title ? item.key + " " + item.title : item.key)).join("、");
}
function inclusionLabel(branch: Branch, incomplete: boolean) {
  if (branch.unresolved)
    return (
      <span className="ir-missing" title={branch.unresolved}>
        分支异常
      </span>
    );
  if (incomplete || !branch.expectedCommits) return "未完成检查";
  const missing = branch.missingCommits || [];
  if (!missing.length && (branch.equivalentCommits || []).length)
    return <span className="ir-added">已包含（提交号不同）</span>;
  if (!missing.length) return <span className="ir-added">已包含</span>;
  const labeled = missing.map((sha) => commitWithSubject(sha, branch.commitDetails));
  const text =
    labeled.length <= 3
      ? "未包含（" + labeled.join("、") + "）"
      : "未包含（" + labeled.length + " 个提交）";
  return (
    <span className="ir-missing" title={labeled.join("、")}>
      {text}
    </span>
  );
}
function UncoveredRequirementsNote({ items }: { items: Array<{ key: string; title?: string }> }) {
  if (!items.length) return null;
  return <p className="ir-note ir-missing">需求未配置仓库：{uncoveredRequirementText(items)}</p>;
}
export function IntegrityReport({ analysis }: { analysis: ReportAnalysis }) {
  if (analysis.formatVersion < 5)
    return (
      <>
        <p className="ir-note">旧审查口径，请重新审查</p>
        <UncoveredRequirementsNote items={analysis.uncoveredRequirements || []} />
      </>
    );
  return (
    <div className="ir-report ir-simple">
      <UncoveredRequirementsNote items={analysis.uncoveredRequirements || []} />
      {analysis.results.map((repo) => {
        const outside = repo.nonVersionEntries || [];
        const incomplete = repo.status === "ERROR";
        const unresolvedBranches = repo.branches.filter((branch) => branch.unresolved);
        return (
          <section className="ir-repository" key={repo.repositoryId}>
            <header>
              <h3>{repo.alias}</h3>
              <span className="ir-simple-count">{reviewLabel(repo.status)}</span>
            </header>
            {incomplete && <p className="ir-note">{repo.error || "检查失败。"}</p>}
            {unresolvedBranches.length > 0 && (
              <p className="ir-note ir-missing">
                分支异常：{unresolvedBranches.map((branch) => branch.name).join("、")}
                （远端不存在，可能尚未推送；同仓库其他分支已照常检查）
              </p>
            )}
            {repo.status === "CONFLICT" && (
              <p className="ir-note">
                staging 合入 production 存在冲突；以下仍是 staging 内容检查。
              </p>
            )}
            <div className="ir-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>版本内分支</th>
                    <th>staging 是否包含</th>
                  </tr>
                </thead>
                <tbody>
                  {repo.branches.map((branch) => (
                    <tr key={branch.name}>
                      <td>
                        <code>{branch.name}</code>
                      </td>
                      <td>{inclusionLabel(branch, incomplete)}</td>
                    </tr>
                  ))}
                  {!repo.branches.length && (
                    <tr>
                      <td colSpan={2}>未获取分支清单</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {outside.length > 0 && (
              <>
                <h4>staging 多出的非版本内分支</h4>
                <div className="ir-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>分支 / commit ID</th>
                        <th>检查结果</th>
                      </tr>
                    </thead>
                    <tbody>
                      {outside.map((entry) => (
                        <tr key={entry.kind + ":" + (entry.name || entry.sha)}>
                          <td>
                            <code title={entry.sha}>{entry.name || entry.sha}</code>
                          </td>
                          <td className="ir-missing">
                            {entry.kind === "branch" ? "本次引入，未在版本清单" : entry.reason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
