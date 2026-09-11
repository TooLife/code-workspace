import "./integrity-report.css";
type Branch = { name: string; expectedCommits?: string[]; missingCommits?: string[]; coveredCommits?: string[] };
type OutsideEntry = { kind: "branch" | "commit"; name?: string; sha: string; reason: string };
type RepositoryResult = { repositoryId: string; alias: string; status: string; error?: string; branches: Branch[]; nonVersionEntries?: OutsideEntry[] };
export type ReportAnalysis = { results: RepositoryResult[]; excludedRepositories: { repositoryId: string; alias: string; reason: string }[]; requirements: { id: string; key: string; title: string }[]; uncoveredRequirements: { id: string; key: string }[]; formatVersion: number };
export function reviewLabel(status: string) { return status === "PASS" ? "审查通过" : "审查不通过"; }
export function IntegrityReport({ analysis }: { analysis: ReportAnalysis }) {
  if (analysis.formatVersion < 3) return <p className="ir-note">此报告使用旧审查口径。请点击“重新审查”，按 production → 合并 staging 的提交图生成分支清单。</p>;
  return <div className="ir-report ir-simple">{analysis.results.map(repo => {
    const outside = repo.nonVersionEntries || [];
    const blocked = ["ERROR", "CONFLICT"].includes(repo.status);
    return <section className="ir-repository" key={repo.repositoryId}>
      <header><h3>{repo.alias}</h3><span className="ir-simple-count">{reviewLabel(repo.status)}</span></header>
      {blocked && <p className="ir-note">{repo.error || "模拟合并冲突，检查未完成。"}</p>}
      <div className="ir-table-wrap"><table><thead><tr><th>版本内分支</th><th>是否包含</th></tr></thead><tbody>{repo.branches.map(branch => <tr key={branch.name}><td><code>{branch.name}</code></td><td>{blocked || !branch.expectedCommits ? "未完成检查" : branch.missingCommits?.length ? <span className="ir-missing">{"未包含"}</span> : <span className="ir-added">已包含</span>}</td></tr>)}{!repo.branches.length && <tr><td colSpan={2}>未获取分支清单</td></tr>}</tbody></table></div>
      {outside.length > 0 && <><h4>非版本内分支</h4><div className="ir-table-wrap"><table><thead><tr><th>分支 / commit ID</th><th>检查结果</th></tr></thead><tbody>{outside.map(entry => <tr key={entry.kind + ":" + (entry.name || entry.sha)}><td><code title={entry.sha}>{entry.name || entry.sha}</code></td><td className="ir-missing">{entry.kind === "branch" ? "本次引入，未在版本清单" : entry.reason}</td></tr>)}</tbody></table></div></>}
    </section>;
  })}{analysis.uncoveredRequirements.length > 0 && <p className="ir-note">需求未配置仓库：{analysis.uncoveredRequirements.map(r => r.key).join("、")}</p>}</div>;
}
