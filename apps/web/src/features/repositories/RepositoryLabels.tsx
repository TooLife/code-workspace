import { type Repository } from "../../shared/types.ts";
export function RepositoryLabels({ repository }: { repository: Repository }) {
  const review = repository.reviewEnabled !== 0 && repository.reviewEnabled !== false;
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
    </div>
  );
}
