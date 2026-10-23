import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { formatTime } from "../../shared/api/client";
import { useApiQuery } from "../../shared/hooks/useApiQuery.ts";
import { useWorkbenchRoot } from "../../shared/hooks/useWorkbenchRoot.ts";
import { clientWorkspace } from "../../shared/lib/client-platform";
import { type Workspace } from "../../shared/types.ts";
import { Empty } from "../../shared/ui/Empty.tsx";
import { ErrorState } from "../../shared/ui/ErrorState.tsx";
import { Icon } from "../../shared/ui/Icon.tsx";
import { Search } from "../../shared/ui/Search.tsx";
import { JobPanel } from "../jobs/JobPanel.tsx";
import { CreateWorkspaceDialog } from "./CreateWorkspaceDialog.tsx";
export function WorkspaceList() {
  const navigate = useNavigate();
  const { data = [], isLoading, error } = useApiQuery<Workspace[]>(["workspaces"], "/workspaces");
  const root = useWorkbenchRoot();
  const [search, setSearch] = useState("");
  const [jobId, setJobId] = useState("");
  const items = data.map((workspace) => clientWorkspace(workspace, root.parentFolder));
  const filtered = useMemo(
    () => items.filter((item) => JSON.stringify(item).toLowerCase().includes(search.toLowerCase())),
    [items, search],
  );
  return (
    <section className="page enter">
      <div className="workspace-list-heading">
        <CreateWorkspaceDialog onCreated={setJobId} />
        <Search
          showShortcut={false}
          value={search}
          onChange={setSearch}
          placeholder={
            isLoading ? "加载 Workspace…" : `搜索 ${data.length} 个 Workspace、需求、版本或仓库`
          }
        />
      </div>
      {error ? (
        <ErrorState error={error} />
      ) : isLoading || !root.ready ? (
        <div className="skeleton-grid" />
      ) : !jobId && filtered.length === 0 ? (
        <Empty
          title="还没有 Workspace"
          detail="点击「创建 Workspace」选择仓库并生成本地目录；已存在于本机的工作台目录会自动识别。"
        />
      ) : (
        <div className="workspace-grid">
          {jobId && (
            <JobPanel
              variant="card"
              jobId={jobId}
              onDone={(job) => {
                const workspaceId = (job.result as { workspaceId?: string } | undefined)
                  ?.workspaceId;
                if (workspaceId) navigate("/workspaces/" + workspaceId);
              }}
            />
          )}
          {filtered.map((workspace, index) => (
            <Link
              to={`/workspaces/${workspace.id}`}
              className="workspace-card"
              style={{ animationDelay: `${index * 35}ms` }}
              key={workspace.id}
            >
              <div className="card-top workspace-card-heading">
                <h2 title={workspace.slug}>{workspace.slug}</h2>
                <span
                  className={
                    "workspace-kind-badge " + (workspace.kind === "virtual" ? "virtual" : "local")
                  }
                >
                  {workspace.kind === "virtual" ? "虚拟" : "本地"}
                </span>
              </div>
              <p className={workspace.description ? undefined : "is-empty"}>
                {workspace.description || "未添加说明"}
              </p>
              <div className="workspace-card-badges">
                <span
                  className={
                    "workspace-requirement-badge " +
                    (workspace.requirementId ? "linked" : "unlinked")
                  }
                  title={
                    workspace.requirementId
                      ? [workspace.requirementKey, workspace.requirementTitle]
                          .filter(Boolean)
                          .join(" · ")
                      : "这个 Workspace 尚未关联需求"
                  }
                >
                  <Icon name="file" />
                  {workspace.requirementId
                    ? "已关联 · " + (workspace.requirementKey || "需求")
                    : "未关联需求"}
                </span>
                {workspace.archivedAt && <span className="archive-label">已归档</span>}
              </div>
              <footer>
                <span className="workspace-card-origin">
                  {workspace.creatorName && (
                    <span title={"创建人 " + workspace.creatorName}>{workspace.creatorName}</span>
                  )}
                  <span>{formatTime(workspace.mtimeMs)}</span>
                </span>
                <strong>{workspace.repositories.length} 个仓库</strong>
              </footer>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
