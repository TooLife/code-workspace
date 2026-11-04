import { type Repository } from "../../shared/types.ts";
export function RepositoryLabels({ repository }: { repository: Repository }) {
  const review = repository.reviewEnabled !== 0 && repository.reviewEnabled !== false;
  const summary = repository.aiSummaryEnabled !== 0 && repository.aiSummaryEnabled !== false;
  return (
    <div className="repository-labels">
      <span
        className="repository-compare-label"
        title={"Commit 对比分支：origin/" + (repository.commitCompareBranch || "production")}
      >
        Commit 对比 <code>{repository.commitCompareBranch || "production"}</code>
      </span>
      <span className={"repository-review-label " + (review ? "enabled" : "disabled")}>
        {review ? "参与审查" : "不参与审查"}
      </span>
      <span className={"repository-review-label " + (summary ? "enabled" : "disabled")}>
        {summary ? "自动摘要" : "关闭摘要"}
      </span>
    </div>
  );
}
