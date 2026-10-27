import { useState } from "react";
import { Link } from "react-router-dom";
import { formatTime } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Requirement } from "../../shared/types.ts";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { ArchivedNotice } from "../archive/ArchivedNotice.tsx";
import { AssociateWorkspaceDialog } from "./AssociateWorkspaceDialog.tsx";
import { CancelRequirementDialog } from "./CancelRequirementDialog.tsx";
import { RequirementNumberDialog } from "./RequirementNumberDialog.tsx";
import { RequirementWorkspacePanel } from "./RequirementWorkspacePanel.tsx";
export function RequirementDetail({ id }: { id: string }) {
  const { data, error } = useApiQuery<Requirement>(["requirement", id], "/requirements/" + id);
  const [jobId, setJobId] = useState("");
  if (error) return <ErrorState error={error} />;
  if (!data) return <div className="skeleton detail" />;
  return (
    <section className="enter unified-detail requirement-detail requirement-focused">
      <ArchivedNotice archivedAt={data.archivedAt} cancelledAt={data.cancelledAt} />
      <div className="workspace-breadcrumb">
        <Link to="/requirements">需求</Link>
        <span>/</span>
        <span>{data.key}</span>
      </div>
      <div className="detail-hero">
        <div>
          <div className="eyebrow">
            {data.key}
            {!data.archivedAt && data.key.startsWith("DRAFT-") && (
              <RequirementNumberDialog requirement={data} />
            )}
          </div>
          <h1>{data.title}</h1>
          <div className="requirement-release-meta">
            {data.versions?.length ? (
              data.versions.map((version) => (
                <Link
                  className="requirement-release-badge"
                  key={version.id}
                  to={"/versions/" + version.id}
                >
                  <Icon name="tag" />
                  <strong>{version.name}</strong>
                  <span>
                    {version.releaseDate ? "发布 " + version.releaseDate : "发布日期待定"}
                  </span>
                </Link>
              ))
            ) : (
              <Link className="requirement-release-unlinked" to="/versions/unscheduled">
                待排期
              </Link>
            )}
            <span className="requirement-updated-at">更新于 {formatTime(data.updatedAt)}</span>
          </div>
        </div>
        {!data.archivedAt && (
          <div className="workspace-actions">
            <AssociateWorkspaceDialog requirement={data} onCreated={setJobId} />
            <CancelRequirementDialog requirement={data} />
          </div>
        )}
      </div>
      <div className="unified-main">
        <article className="panel prose">
          <div className="panel-heading">
            <h3>需求内容</h3>
          </div>
          <p>{data.contentMd || "尚未填写需求内容。"}</p>
        </article>
        <RequirementWorkspacePanel data={data} jobId={jobId} />
      </div>
    </section>
  );
}
