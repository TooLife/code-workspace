import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Repository, type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { PushPlanDialog } from "../releases/PushPlanDialog.tsx";
import {
  commitWithSubject,
  reviewLabel,
  uncoveredRequirementText,
  type ReportAnalysis,
  type ScriptChanges,
} from "./IntegrityReport";
import { VersionAuditProgress } from "./VersionAuditProgress.tsx";

function ScriptChangeButton({ alias, items }: { alias: string; items: ScriptChanges["items"] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <>
      {" · "}
      <button type="button" className="aggregate-script-toggle" onClick={() => setOpen(true)}>
        脚本变更
      </button>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content aggregate-script-dialog">
            <Dialog.Title>{alias} 脚本变更</Dialog.Title>
            <Dialog.Description>共 {items.length} 项表结构或字段类型变更。</Dialog.Description>
            <ul className="aggregate-script-list">
              {items.map((item) => (
                <li key={(item.branch || "") + ":" + item.path}>
                  <code>
                    {item.branch ? "分支" + item.branch + " · " : ""}
                    {item.path}
                  </code>
                  <span>{item.reason}</span>
                </li>
              ))}
            </ul>
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button type="button">关闭</button>
              </Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

export function AggregatedRepositoryReview({
  version,
  enabled = true,
}: {
  version: Version;
  enabled?: boolean;
}) {
  type Report = {
    id: string;
    result: string;
    createdAt: string;
    stale: boolean;
    analysis?: ReportAnalysis;
  };
  const reports = useApiQuery<Report[]>(
    ["integrity-reports", version.id],
    "/versions/" + version.id + "/integrity-reports",
    enabled,
  );
  const registry = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const report = reports.data?.[0];
  const historical = false;
  const usable = Boolean(
    report && !report.stale && !historical && report.analysis && report.analysis.formatVersion >= 5,
  );
  const clean = (name: string) =>
    name
      .replace(/^refs\/remotes\/origin\//, "")
      .replace(/^refs\/heads\//, "")
      .replace(/^origin\//, "");
  const isExcluded = (repo: Repository) => {
    const current = registry.data?.find((item) => item.id === repo.id || item.alias === repo.alias);
    return Boolean(
      current?.reviewEnabled === 0 ||
      current?.reviewEnabled === false ||
      (!current &&
        report?.analysis?.excludedRepositories.some(
          (item) => item.repositoryId === repo.id || item.alias === repo.alias,
        )),
    );
  };
  const orderedRepositories = [...(version.repositories || [])].sort(
    (left, right) => Number(isExcluded(left)) - Number(isExcluded(right)),
  );
  function statusIcon(state: "included" | "missing" | "outside" | "unknown", label: string) {
    return (
      <span
        className={"aggregate-review-icon " + state}
        title={label}
        role="img"
        aria-label={label}
      >
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          {state === "included" ? (
            <path d="m3 8 3 3 7-7" />
          ) : state === "missing" ? (
            <path d="m4 4 8 8M12 4l-8 8" />
          ) : state === "outside" ? (
            <path d="M8 3v10M3 8h10" />
          ) : (
            <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" />
          )}
        </svg>
      </span>
    );
  }
  const uncovered = report?.analysis?.uncoveredRequirements || [];
  const loadingSide = !enabled || (reports.isLoading && !reports.data);
  return (
    <article className="panel aggregate-review-panel">
      <div className="panel-heading aggregate-review-heading">
        <h3>聚合仓库</h3>
        <div className="aggregate-review-heading-actions">
          {report && (
            <span
              className={
                "aggregate-review-result " +
                (usable ? (report.result === "PASS" ? "pass" : "fail") : "unknown")
              }
            >
              {report.stale
                ? "报告已过期"
                : historical
                  ? "历史报告"
                  : (report.analysis?.formatVersion || 0) < 5
                    ? "旧审查口径，请重新审查"
                    : reviewLabel(report.result)}
            </span>
          )}
          {!version.archivedAt && <PushPlanDialog version={version} />}
          {!version.archivedAt && <VersionAuditProgress versionId={version.id} />}
        </div>
      </div>

      {report && !usable && (
        <p className="aggregate-review-note">
          {report.stale
            ? "版本范围或配置已变化，请重新审查。"
            : historical
              ? "当前选择历史报告，分支状态不作为当前结论。"
              : "旧审查口径，请重新审查"}
        </p>
      )}
      {loadingSide && <p className="ir-note">正在加载聚合仓库…</p>}
      {reports.error && <ErrorState error={reports.error} />}
      {!loadingSide && (
        <div className="aggregate-review-legend">
          {statusIcon("included", "版本内已包含")}已包含 {statusIcon("missing", "版本内未包含")}
          未包含 {statusIcon("outside", "非版本内")}非版本内
        </div>
      )}
      {!loadingSide && (
        <div className="version-repository-groups">
          {orderedRepositories.map((repo) => {
            const excluded = isExcluded(repo);
            const result = report?.analysis?.results.find(
              (item) => item.repositoryId === repo.id || item.alias === repo.alias,
            );
            const repoScripts =
              usable && report?.analysis?.scriptChanges?.status === "found"
                ? (report.analysis.scriptChanges.items || []).filter(
                    (item) => item.repository === repo.alias || item.repository === repo.id,
                  )
                : [];
            const failed = Boolean(result && result.status === "ERROR");
            const reason = excluded
              ? "不参与审查"
              : !report
                ? "未审查"
                : !usable
                  ? "无有效当前审查结论"
                  : failed
                    ? result?.error || "检查失败"
                    : result?.status === "CONFLICT"
                      ? "staging 合入 production 冲突"
                      : "未完成检查";
            return (
              <div className="version-repository-group" key={repo.id || repo.alias}>
                <div className="version-repository-heading">
                  <span className="aggregate-repo-icon">
                    <Icon name="repo" />
                  </span>
                  {repo.id ? (
                    <Link to={"/repositories/" + repo.id}>{repo.alias}</Link>
                  ) : (
                    <strong>{repo.alias}</strong>
                  )}
                  <small>
                    {excluded
                      ? "不参与审查"
                      : failed
                        ? "检查未完成"
                        : result?.status === "CONFLICT"
                          ? "合入 production 冲突"
                          : (repo.branches?.length || 0) + " 个版本内分支"}
                    <ScriptChangeButton alias={repo.alias} items={repoScripts} />
                  </small>
                </div>
                <div className="version-branch-list">
                  {repo.branches?.map((name) => {
                    const branch = result?.branches.find(
                      (item) => clean(item.name) === clean(name),
                    );
                    const unresolved = usable && !excluded && Boolean(branch?.unresolved);
                    const known =
                      usable && !excluded && !failed && Boolean(branch?.expectedCommits);
                    const included = known && !branch?.missingCommits?.length;
                    const differentSha = included && Boolean(branch?.equivalentCommits?.length);
                    const missing = branch?.missingCommits || [];
                    const missingLabeled = missing.map((sha) =>
                      commitWithSubject(sha, branch?.commitDetails),
                    );
                    const missingText =
                      missingLabeled.length <= 3
                        ? missingLabeled.join("、")
                        : missingLabeled.length + " 个提交";
                    const label = unresolved
                      ? branch?.unresolved || "分支异常：远端不存在"
                      : known
                        ? included
                          ? differentSha
                            ? "版本内已包含（提交号不同）"
                            : "版本内已包含"
                          : "版本内未包含（" + missingText + "）"
                        : reason;
                    return (
                      <div
                        className="aggregate-branch aggregate-reviewed-branch"
                        key={name}
                        title={name + " · " + label}
                      >
                        {statusIcon(
                          unresolved
                            ? "missing"
                            : known
                              ? included
                                ? "included"
                                : "missing"
                              : "unknown",
                          label,
                        )}
                        <code>{name}</code>
                      </div>
                    );
                  })}
                  {(repo.hasUnknownBranch || !repo.branches?.length) && (
                    <span className="muted">未记录分支</span>
                  )}
                  {!excluded &&
                    result?.nonVersionEntries?.flatMap((entry) => {
                      const reasonLabel =
                        usable && !failed ? "非版本内：" + entry.reason : "历史记录";
                      const details = entry.commitDetails?.length
                        ? entry.commitDetails
                        : [{ sha: entry.sha, shortSha: entry.sha.slice(0, 7), subject: "" }];
                      return details.map((detail) => {
                        const sha = String(detail.sha || entry.sha);
                        const labeled = commitWithSubject(sha, [detail]);
                        const text = entry.name ? entry.name + " / " + labeled : labeled;
                        return (
                          <div
                            className="aggregate-branch aggregate-reviewed-branch aggregate-outside-branch"
                            key={entry.kind + ":" + (entry.name || entry.sha) + ":" + sha}
                            title={
                              text +
                              " · " +
                              (usable && !failed ? entry.reason : "历史记录，不代表当前结论")
                            }
                          >
                            {statusIcon(usable && !failed ? "outside" : "unknown", reasonLabel)}
                            <code>{text}</code>
                          </div>
                        );
                      });
                    })}
                </div>
              </div>
            );
          })}
          {!version.repositories?.length && <p>尚无关联仓库</p>}
        </div>
      )}
      {uncovered.length > 0 && (
        <p className="aggregate-review-note" role="status">
          需求未配置仓库：{uncoveredRequirementText(uncovered)}
        </p>
      )}
    </article>
  );
}
