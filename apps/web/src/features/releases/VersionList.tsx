import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../../shared/api/client";
import { daysUntilRelease } from "./release-calendar.ts";
import { batchName, message, workspaceSummary } from "./release-labels.ts";
import { type Batch, type Numbering, type Requirement } from "./types.ts";
import { NewVersionDialog } from "./VersionDialogs.tsx";
export function VersionList() {
  const versions = useQuery({ queryKey: ["versions"], queryFn: () => api<Batch[]>("/versions") }),
    requirements = useQuery({
      queryKey: ["requirements"],
      queryFn: () => api<Requirement[]>("/requirements"),
    }),
    config = useQuery({
      queryKey: ["version-numbering"],
      queryFn: () => api<Numbering>("/settings/version-numbering"),
    });
  const rows = versions.data || [],
    groups = new Map<string, Batch[]>();
  for (const row of rows) {
    const key = row.releaseDate || "";
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  return (
    <section className="page enter release-calendar">
      <header className="release-page-header">
        <div>
          <div className="eyebrow">RELEASE PLAN</div>
        </div>
        <div className="workspace-actions">
          <Link className="button-link" to="/versions/archives">
            归档
          </Link>
          <NewVersionDialog />
        </div>
      </header>
      <div className="release-context-bar">
        <div className="release-context-version">
          <span className="release-context-label">最近已发布</span>
          <strong>{config.data?.latest || "—"}</strong>
        </div>
        <Link className="release-context-pending" to="/versions/unscheduled">
          <span>待排期需求</span>
          <strong>
            {requirements.data ? requirements.data.filter((r) => !r.versions?.length).length : "—"}
          </strong>
        </Link>
      </div>
      {versions.error && <p role="alert">{message(versions.error)}</p>}
      {versions.isLoading ? (
        <p>正在加载发布计划…</p>
      ) : !rows.length ? (
        <div className="release-empty">
          <h3>从一个发布日期开始</h3>
          <p>新建版本并安排需求，系统会为有日期的版本自动编号。</p>
          <NewVersionDialog />
        </div>
      ) : (
        <div className="release-timeline">
          {[...groups].map(([date, batches]) => (
            <section className="release-day" key={date || "undated"}>
              <header>
                <span>{date ? date.slice(0, 7) : "待定"}</span>
                <strong>{date ? date.slice(8) : "—"}</strong>
              </header>
              <div>
                {batches.map((batch) => {
                  const linked = (requirements.data || []).filter((item) =>
                    item.versions?.some((version) => version.id === batch.id),
                  );
                  const audit =
                    batch.auditResult === "PASS"
                      ? "审查通过"
                      : batch.auditResult === "STALE"
                        ? "需重新审查"
                        : batch.auditResult
                          ? "审查未通过"
                          : "";
                  return (
                    <article className="release-batch-card" key={batch.id}>
                      <div className="release-batch-summary">
                        <Link to={"/versions/" + batch.id}>
                          <span
                            className={"release-state " + (batch.publishedAt ? "published" : "")}
                          >
                            {batch.publishedAt ? "已发布" : date ? "待发布" : "日期待定"}
                          </span>
                          <h2>{batchName(batch.name)}</h2>
                          {batch.notesMd?.trim() && <p>{batch.notesMd.trim()}</p>}
                          <div>
                            <span>{daysUntilRelease(batch.releaseDate)}</span>
                            <span>
                              {linked.length} 个需求{audit ? " · " + audit : ""}
                            </span>
                          </div>
                        </Link>
                      </div>
                      <div className="release-batch-requirements">
                        {linked.length ? (
                          linked.map((item) => {
                            const summary = workspaceSummary(item);
                            return (
                              <Link
                                className="release-batch-requirement"
                                key={item.id}
                                to={"/requirements/" + item.id}
                              >
                                <b>{item.key}</b>
                                <strong>{item.title}</strong>
                                <em
                                  className={summary ? undefined : "is-empty"}
                                  title={summary || "未关联"}
                                >
                                  {summary || "未关联"}
                                </em>
                              </Link>
                            );
                          })
                        ) : (
                          <p className="is-empty">没有关联需求</p>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
