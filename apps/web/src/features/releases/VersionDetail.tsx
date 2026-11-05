import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Version } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { ArchivedNotice } from "../archive/ArchivedNotice.tsx";
import { ArchiveVersionDialog } from "../archive/ArchiveVersionDialog.tsx";
import { JobPanel } from "../jobs/JobPanel.tsx";
import { AggregatedRepositoryReview } from "../reviews/AggregatedRepositoryReview.tsx";
import { UncoveredRequirementMark } from "../reviews/UncoveredRequirementMark.tsx";
import { NewVersionDialog, PublishVersionDialog, SplitVersionDialog } from "./ReleasePlanning";
import { VersionRequirementsDialog } from "./VersionRequirementsDialog.tsx";
export function VersionDetail({ id }: { id: string }) {
  const client = useQueryClient();
  const { data, error } = useApiQuery<Version>(["version", id], `/versions/${id}`);
  const [jobId, setJobId] = useState("");
  const [sideReady, setSideReady] = useState(false);
  useEffect(() => {
    setSideReady(true);
  }, [id]);
  const audit = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>(`/versions/${id}/audits`, { method: "POST", body: "{}" }),
    onSuccess: ({ jobId }) => setJobId(jobId),
  });
  if (error) return <ErrorState error={error} />;
  if (!data) return <div className="skeleton detail" />;
  return (
    <section className="enter unified-detail version-detail">
      <ArchivedNotice archivedAt={data.archivedAt} />
      <div className="workspace-breadcrumb">
        <Link to="/versions">版本</Link>
        <span>/</span>
        <span>{data.name}</span>
      </div>
      <div className="detail-hero">
        <div>
          <h1>{data.releaseDate || "日期待定"}</h1>
          <p className="release-hero-number">
            {data.releaseDate ? data.name : "未编号"}
            {data.publishedAt ? " · 已发布" : ""}
          </p>
          <p>{data.notesMd || "未添加版本说明"}</p>
          <div className="version-overview">
            <span>
              需求 <strong>{data.requirements?.length || 0}</strong>
            </span>
            <span>
              仓库 <strong>{data.repositories?.length || 0}</strong>
            </span>
            <span>
              最近审查{" "}
              <strong className={"result-text " + (data.latestAudit?.result || "")}>
                {data.latestAudit?.result || "未审查"}
              </strong>
            </span>
          </div>
        </div>
        <div className="workspace-actions">
          {!data.archivedAt && !data.publishedAt && (
            <>
              <NewVersionDialog version={data} />
              <SplitVersionDialog version={data} />
              <PublishVersionDialog version={data} />
            </>
          )}
          {(data.publishedAt || data.archivedAt) && <ArchiveVersionDialog version={data} />}
        </div>
      </div>
      <div className="unified-layout">
        <div className="unified-main">
          <article className="panel span-2">
            <div className="panel-heading">
              <h3>版本需求</h3>
              {!data.archivedAt && !data.publishedAt && (
                <VersionRequirementsDialog version={data} />
              )}
            </div>
            {!data.requirements?.length && <p>尚未关联需求，点击“管理需求”添加。</p>}
            {data.requirements && data.requirements.length > 0 && (
              <div className="version-requirement-list">
                {data.requirements.map((item) => (
                  <Link
                    className="version-requirement-row"
                    key={item.id}
                    to={`/requirements/${item.id}`}
                    title={item.key + " " + item.title}
                  >
                    <b>{item.key}</b>
                    <strong>{item.title}</strong>
                    <UncoveredRequirementMark
                      versionId={data.id}
                      requirementId={item.id}
                      enabled={sideReady}
                    />
                  </Link>
                ))}
              </div>
            )}
          </article>
          {audit.error && <ErrorState error={audit.error} />}
          {jobId && (
            <JobPanel
              jobId={jobId}
              onDone={() => {
                client.invalidateQueries({ queryKey: ["version", id] });
                client.invalidateQueries({ queryKey: ["integrity-reports", id] });
              }}
            />
          )}
        </div>
        <aside className="version-repositories-column">
          <AggregatedRepositoryReview version={data} enabled={sideReady} />
        </aside>
      </div>
    </section>
  );
}
