import "./integrity-report.css";
type Branch = {
  name: string;
  expectedCommits?: string[];
  missingCommits?: string[];
  coveredCommits?: string[];
  unresolved?: string;
};
type OutsideEntry = { kind: "branch" | "commit"; name?: string; sha: string; reason: string };
type RepositoryResult = {
  repositoryId: string;
  alias: string;
  status: string;
  error?: string;
  branches: Branch[];
  nonVersionEntries?: OutsideEntry[];
};
export type ReportAnalysis = {
  results: RepositoryResult[];
  excludedRepositories: { repositoryId: string; alias: string; reason: string }[];
  requirements: { id: string; key: string; title: string }[];
  uncoveredRequirements: { id: string; key: string; title?: string }[];
  formatVersion: number;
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
  if (!missing.length) return <span className="ir-added">已包含</span>;
  const shorts = missing.map((sha) => sha.slice(0, 7));
  const text =
    shorts.length <= 3
      ? "未包含（" + shorts.join("、") + "）"
      : "未包含（" + shorts.length + " 个提交）";
  return (
    <span className="ir-missing" title={shorts.join("、")}>
      {text}
    </span>
  );
}
function UncoveredRequirementsNote({ items }: { items: Array<{ key: string; title?: string }> }) {
  if (!items.length) return null;
  return <p className="ir-note ir-missing">需求未配置仓库：{uncoveredRequirementText(items)}</p>;
}
export function IntegrityReport({ analysis }: { analysis: ReportAnalysis }) {
  if (analysis.formatVersion < 4)
    return (
      <>
        <p className="ir-note">
          此报告使用旧审查口径。请点击“重新审查”，按 staging 相对 production
          的提交图检查版本内分支是否进入、提交是否合并，以及是否多出清单外变更。
        </p>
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
