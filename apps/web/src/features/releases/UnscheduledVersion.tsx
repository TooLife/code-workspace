import { useState } from "react";
import { Link } from "react-router-dom";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { type Requirement } from "../../shared/types.ts";
import { Empty } from "../../shared/ui/Empty.tsx";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { ToastMessage } from "../../shared/ui/notifications";
import { NewVersionDialog, ScheduleRequirementDialog } from "./ReleasePlanning";
export function UnscheduledVersion() {
  const { data, error, isLoading } = useApiQuery<Requirement[]>(["requirements"], "/requirements");
  const [search, setSearch] = useState("");
  const [scheduled, setScheduled] = useState<{ id: string; name: string; key: string } | null>(
    null,
  );
  const pending = (data || []).filter((item) => !item.versions?.length);
  const items = pending.filter((item) =>
    [item.key, item.title, item.workspaceSlug]
      .join(" ")
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  return (
    <section className="page enter unified-detail unscheduled-detail">
      <div className="workspace-breadcrumb">
        <Link to="/versions">版本</Link>
        <span>/</span>
        <span>待排期</span>
      </div>
      <div className="detail-hero">
        <div>
          <div className="eyebrow">系统默认分组</div>
          <h1>待排期</h1>
          <p>未关联版本的需求自动汇总于此。解除版本关联后，需求会重新回到这里。</p>
        </div>
        <NewVersionDialog />
      </div>
      {scheduled && <ToastMessage>{scheduled.key + " 已关联 " + scheduled.name}</ToastMessage>}
      <div className="unified-main">
        <article className="panel">
          <div className="panel-heading">
            <h3>
              待排期需求 <small>{pending.length}</small>
            </h3>
            <input
              className="unscheduled-search"
              aria-label="搜索待排期需求"
              placeholder="搜索编号、标题或 Workspace"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          {error ? (
            <ErrorState error={error} />
          ) : isLoading ? (
            <p>正在加载需求…</p>
          ) : items.length ? (
            items.map((item) => (
              <div className="unscheduled-row" key={item.id}>
                <Link
                  className="relation-card unscheduled-requirement"
                  to={"/requirements/" + item.id}
                >
                  <div>
                    <b>{item.key}</b>
                    <span>
                      <strong>{item.title}</strong>
                      <small>
                        {item.workspaceSlug
                          ? "Workspace · " + item.workspaceSlug
                          : "尚未关联 Workspace"}{" "}
                        · {item.repositoryCount || 0} 个仓库
                      </small>
                    </span>
                  </div>
                  <Icon name="arrow" />
                </Link>
                <ScheduleRequirementDialog
                  requirement={item}
                  onScheduled={(version) => setScheduled({ ...version, key: item.key })}
                />
              </div>
            ))
          ) : (
            <Empty
              title={pending.length ? "没有匹配的需求" : "暂无待排期需求"}
              detail={
                pending.length
                  ? "试试其他编号或关键词。"
                  : "新建需求或解除版本关联后，会自动出现在这里。"
              }
            />
          )}
        </article>
      </div>
    </section>
  );
}
