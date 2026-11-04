import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { api } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Repository } from "../../shared/types.ts";
import { Empty } from "../../shared/ui/Empty.tsx";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { SoftPath } from "../../shared/ui/SoftPath.tsx";
import { NewRepositoryDialog } from "./NewRepositoryDialog.tsx";
import { RepositoryActions } from "./RepositoryActions.tsx";
import { RepositoryAiSummaryPanel } from "./RepositoryAiSummary.tsx";
import { RepositoryLabels } from "./RepositoryLabels.tsx";
import { RepositoryRemoteAddress } from "./RepositoryRemoteAddress.tsx";
export function Repositories() {
  const { id } = useParams();
  const { data = [], error } = useApiQuery<Repository[]>(["repositories"], "/repositories");
  const detail = useQuery({
    queryKey: ["repository", id],
    queryFn: () => api<Repository>(`/repositories/${id}`),
    enabled: Boolean(id),
  });
  if (id)
    return (
      <section className="page enter unified-detail repository-detail">
        <div className="workspace-breadcrumb">
          <Link to="/repositories">仓库</Link>
          <span>/</span>
          <span>{detail.data?.alias || "详情"}</span>
        </div>
        {detail.error ? (
          <ErrorState error={detail.error} />
        ) : (
          detail.data && (
            <>
              <div className="detail-hero">
                <div>
                  <div className="eyebrow">REPOSITORY</div>
                  <h1>{detail.data.alias}</h1>
                </div>
                <RepositoryActions repository={detail.data} />
              </div>
              <div className="unified-layout">
                <div className="unified-main">
                  <div className="panel">
                    <div className="panel-heading">
                      <h3>关联需求</h3>
                      <span>{detail.data.requirements?.length || 0}</span>
                    </div>
                    {detail.data.requirements?.map((req) => (
                      <Link className="relation-card" key={req.id} to={`/requirements/${req.id}`}>
                        <div>
                          <b>{req.key}</b>
                          <strong>{req.title}</strong>
                        </div>
                        <Icon name="arrow" />
                      </Link>
                    ))}
                    {!detail.data.requirements?.length && <p className="muted">尚未关联需求</p>}
                  </div>
                </div>
                <aside className="unified-sidebar">
                  <section>
                    <h2>仓库信息</h2>
                    <dl>
                      <dt>Commit 对比分支</dt>
                      <dd>
                        <code>{detail.data.commitCompareBranch || "production"}</code>
                      </dd>
                      <dt>版本审查</dt>
                      <dd>
                        {detail.data.reviewEnabled === 0 || detail.data.reviewEnabled === false
                          ? "不参与审查"
                          : "参与审查"}
                      </dd>
                      <dt>自动 AI 摘要</dt>
                      <dd>
                        {detail.data.aiSummaryEnabled === 0 ||
                        detail.data.aiSummaryEnabled === false
                          ? "已关闭"
                          : "已开启"}
                      </dd>
                      <dt>远程地址</dt>
                      <dd>
                        {detail.data.remoteUrl ? (
                          <SoftPath text={detail.data.remoteUrl} />
                        ) : (
                          <code>尚未配置远程地址</code>
                        )}
                      </dd>
                      {detail.data.subpath && (
                        <>
                          <dt>子目录</dt>
                          <dd>
                            <code>{detail.data.subpath}</code>
                          </dd>
                        </>
                      )}
                    </dl>
                  </section>
                  <RepositoryAiSummaryPanel repository={detail.data} />
                </aside>
              </div>
            </>
          )
        )}
      </section>
    );
  return (
    <section className="page enter repository-list-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">REPOSITORIES</div>
        </div>
        <div className="workspace-actions">
          <NewRepositoryDialog />
        </div>
      </div>
      {error ? (
        <ErrorState error={error} />
      ) : (
        <div className="repository-grid">
          {data.length ? (
            data.map((repo) => (
              <Link className="repository-card" to={`/repositories/${repo.id}`} key={repo.id}>
                <span className="workspace-glyph">{repo.alias.slice(0, 2).toUpperCase()}</span>
                <div>
                  <h2>{repo.alias}</h2>
                  <RepositoryRemoteAddress repository={repo} />
                  <RepositoryLabels repository={repo} />
                  {repo.subpath && <code>{repo.subpath}</code>}
                </div>
                <Icon name="arrow" />
              </Link>
            ))
          ) : (
            <Empty title="还没有仓库" detail="点击「新增仓库」登记远程地址，不会克隆代码。" />
          )}
        </div>
      )}
    </section>
  );
}
