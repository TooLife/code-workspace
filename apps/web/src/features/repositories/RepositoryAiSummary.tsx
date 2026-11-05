import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../../shared/api/client";
import { type Repository, type RepositoryAiSummary as Summary } from "../../shared/types.ts";
import { localApi } from "../assistant/controller.ts";

type SummaryJob = {
  state: string;
  error?: string;
  result?: {
    skipped?: boolean;
    headSha?: string;
    status?: string;
    error?: string;
    summary?: Summary;
  };
};

function enabled(repository: Repository) {
  return repository.aiSummaryEnabled !== 0 && repository.aiSummaryEnabled !== false;
}

function reviewEnabled(repository: Repository) {
  return repository.reviewEnabled !== 0 && repository.reviewEnabled !== false;
}

export function RepositoryAiSummaryPanel({ repository }: { repository: Repository }) {
  const client = useQueryClient();
  const starting = useRef(false);
  const [jobId, setJobId] = useState("");
  const [posted, setPosted] = useState("");
  const [error, setError] = useState("");
  const [forceToken, setForceToken] = useState(0);
  const settings = useQuery({
    queryKey: ["ai-settings", "repo-summary", repository.id],
    queryFn: () => localApi<{ configured: boolean }>("/ai/settings"),
    enabled: enabled(repository),
  });
  const job = useQuery({
    queryKey: ["ai-repo-summary", jobId],
    enabled: Boolean(jobId),
    queryFn: () => localApi<SummaryJob>("/jobs/" + jobId.replace("local:", "")),
    refetchInterval: (query) =>
      ["queued", "pending", "running"].includes(query.state.data?.state || "") ? 1500 : false,
  });
  const running = ["queued", "pending", "running"].includes(job.data?.state || "");
  const configured = Boolean(settings.data?.configured);
  const on = enabled(repository);

  useEffect(() => {
    starting.current = false;
    setJobId("");
    setPosted("");
    setError("");
  }, [repository.id, forceToken]);

  useEffect(() => {
    if (!on || !configured || jobId || starting.current) return;
    starting.current = true;
    void localApi<{ jobId: string }>("/ai/repo-summary", {
      method: "POST",
      body: JSON.stringify({
        repositoryId: repository.id,
        alias: repository.alias,
        remoteUrl: repository.remoteUrl || "",
        subpath: repository.subpath || "",
        force: forceToken > 0,
        knownHead: forceToken > 0 ? "" : repository.aiSummaryHead || "",
      }),
    })
      .then((queued) => setJobId(queued.jobId))
      .catch((failure: Error) => {
        starting.current = false;
        setError(failure.message);
      });
  }, [
    on,
    configured,
    jobId,
    repository.id,
    repository.alias,
    repository.remoteUrl,
    repository.subpath,
    repository.aiSummaryHead,
    forceToken,
  ]);

  useEffect(() => {
    const result = job.data?.state === "succeeded" ? job.data.result : undefined;
    if (!result || posted === jobId) return;
    if (result.skipped) {
      setPosted(jobId);
      return;
    }
    setPosted(jobId);
    void api("/repositories/" + repository.id + "/ai-summary", {
      method: "POST",
      body: JSON.stringify({
        status: result.status || "failed",
        headSha: result.headSha || result.summary?.source?.headSha || "",
        summary: result.summary || null,
        error: result.error || result.summary?.error || "",
      }),
    })
      .then(() => {
        void client.invalidateQueries({ queryKey: ["repository", repository.id] });
        void client.invalidateQueries({ queryKey: ["repositories"] });
      })
      .catch((failure: Error) => setError(failure.message));
  }, [client, job.data, jobId, posted, repository.id]);

  const summary = repository.aiSummary;
  const entities = summary?.entities;
  const tech = summary?.techStack?.items || [];
  const strong = summary?.matchHints?.strong || [];
  const alert = error || job.data?.error || repository.aiSummaryError || "";

  return (
    <article className="panel repository-profile-panel">
      <div className="panel-heading repository-profile-heading">
        <h3>仓库画像</h3>
        <div className="repository-profile-actions">
          {on && (
            <button
              type="button"
              disabled={running || !configured}
              onClick={() => setForceToken((value) => value + 1)}
            >
              {running ? "生成中…" : "重新生成"}
            </button>
          )}
        </div>
      </div>

      <div className="repository-profile-meta">
        <span className="repository-entity-label" title="Commit 对比分支">
          对比 <code>{repository.commitCompareBranch || "production"}</code>
        </span>
        <span
          className={
            "repository-review-label " + (reviewEnabled(repository) ? "enabled" : "disabled")
          }
        >
          {reviewEnabled(repository) ? "参与审查" : "不参与审查"}
        </span>
        <span className={"repository-review-label " + (on ? "enabled" : "disabled")}>
          {on ? "自动摘要" : "关闭摘要"}
        </span>
        {summary?.domain && (
          <span className="repository-review-label enabled">{summary.domain}</span>
        )}
        {summary?.role && summary.role !== "unknown" && (
          <span className="repository-entity-label">{summary.role}</span>
        )}
      </div>

      {!on && (
        <p className="muted repository-profile-empty">
          已关闭自动 AI 仓库摘要。可在「编辑仓库」中开启，用于后续需求创建 Workspace 时预关联仓库。
        </p>
      )}

      {on && !configured && settings.isSuccess && (
        <p className="muted">请先在设置中配置本机 AI 模型。</p>
      )}
      {on && running && <p className="muted">正在扫描源码并生成摘要…</p>}
      {alert && <p role="alert">{alert}</p>}

      {on && summary?.summary && <p className="repository-profile-summary">{summary.summary}</p>}

      {on && entities?.scanned && (entities.items?.length || 0) > 0 && (
        <div className="repository-profile-band">
          <h4>实体边界</h4>
          {entities.note && <p className="muted">{entities.note}</p>}
          <div className="repository-labels repository-summary-labels">
            {(entities.items || []).slice(0, 40).map((item) => (
              <span key={item.path} className="repository-entity-label" title={item.path}>
                {item.name}
              </span>
            ))}
          </div>
          {(entities.items?.length || 0) > 40 && (
            <p className="muted">仅展示前 40 个，完整列表已写入摘要结果。</p>
          )}
        </div>
      )}

      {on && entities && !entities.scanned && (
        <div className="repository-profile-band">
          <h4>实体边界</h4>
          <p className="muted">{entities.note || "未扫描实体边界"}</p>
        </div>
      )}

      {on && strong.length > 0 && (
        <div className="repository-profile-band">
          <h4>匹配词</h4>
          <div className="repository-labels repository-summary-labels">
            {strong.slice(0, 20).map((term) => (
              <span key={term} className="repository-compare-label">
                {term}
              </span>
            ))}
          </div>
        </div>
      )}

      {on && tech.length > 0 && (
        <div className="repository-profile-band">
          <h4>技术栈</h4>
          <div className="repository-labels repository-summary-labels">
            {tech.map((item) => (
              <span key={item} className="repository-entity-label">
                {item}
              </span>
            ))}
          </div>
        </div>
      )}

      {on && summary && repository.aiSummaryUpdatedAt && (
        <p className="muted repository-profile-updated">
          更新于 {repository.aiSummaryUpdatedAt}
          {summary.model ? " · " + summary.model : ""}
        </p>
      )}

      {on && !summary && !running && !alert && configured && (
        <p className="muted repository-profile-empty">尚无摘要，正在等待本机生成。</p>
      )}
    </article>
  );
}
